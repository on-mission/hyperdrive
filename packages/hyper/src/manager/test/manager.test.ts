import { existsSync, writeFileSync } from 'node:fs'
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { deserialize } from 'node:v8'
import { expect, inject, onTestFinished, test, vi } from 'vitest'
import { z } from 'zod'
import { connectSessionManager } from '../../endpoint/client.js'
import { serveSessionManager } from '../../endpoint/server.js'
import type { AskEvent } from '../../events/question-answers.js'
import type { PublicEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import * as keeperHost from '../../host/host.js'
import { decodeSavedValue, encodeSavedValue } from '../../host/saved-value.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { deferHistoryRepair } from '../../host/store-migrations/deferred-repair.js'
import * as keeperClient from '../../keeper/client.js'
import { connectKeeper } from '../../keeper/client.js'
import {
  type MessageAnchor,
  type RequestId,
  sourceKey
} from '../../keeper/record.js'
import {
  catalogueSchema,
  type SelectOption
} from '../../providers/catalogue.js'
import { createCodexServices } from '../../providers/codex/services.js'
import type { FoldOutput } from '../../providers/contract.js'
import type { ProviderSupport } from '../../providers/index.js'
import { stdio, stdioChannel } from '../../test/fake-keeper.js'
import {
  fakeProvider,
  noCapabilities,
  type ServiceFixture,
  withTestServices
} from '../../test/fake-provider.js'
import { createTestSessionManager as createSessionManager } from '../../test/session-manager.js'
import { stopTestKeeper } from '../../test/stop-keeper.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import { createSessionManager as createPublicManager } from '../public.js'

const keeperBinary = inject('hyperKeeperBinary')

const missingMessage = 'The saved fixture conversation was removed.'

const agent = `
  const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  let turn;
  let prompt;
  let introduced = false;
  let pendingSteer;
  process.on('SIGTERM', () => {
    if (prompt !== 'quit-no-reply') process.exit(0);
    const gate = setInterval(() => {
      if (!existsSync('quit-reason')) return;
      clearInterval(gate);
      process.exit(0);
    }, 5);
  });
  const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
  const startup = process.argv[2] === undefined ? undefined : JSON.parse(process.argv[2]);
  if (startup !== undefined) say({ type: 'raw', text: 'startup-selection', reported: startup.reported });
  const missing = { type: 'resume-status', status: 'missing', failure: {
    code: 'fixture-conversation-gone', message: ${JSON.stringify(missingMessage)}
  }};
  if (process.argv[1] === 'resume') {
    if (startup?.refuse || existsSync('resume-missing')) say(missing);
    else say({ type: 'resume-status', status: existsSync('resume-pending') ? 'pending-first-turn' : 'confirmed' });
  }
  if (existsSync('vendor-turn')) {
    turn = 'vendor-background';
    say({ type: 'start', turn });
  }
  if (existsSync('await-ready')) {
    const gate = setInterval(() => {
      if (!existsSync('allow-ready')) return;
      clearInterval(gate);
      say({ type: 'vendor-session', handle: 'ready' });
    }, 10);
  }
  createInterface({ input: process.stdin }).on('line', line => {
    const { command, id } = JSON.parse(line);
    if (command.type === 'prompt') {
      appendFileSync('prompt-writes', id + '\\n');
      turn = id;
      prompt = command.text;
      if (prompt === 'inspect message journal') {
        const { DatabaseSync } = require('node:sqlite');
        const { deserialize } = require('node:v8');
        const db = new DatabaseSync('data/sessions/intent-proof/session.sqlite', { readOnly: true, timeout: 1000 });
        try {
          const entries = db.prepare("SELECT value FROM history WHERE source = 'local'").all()
            .map(row => deserialize(row.value))
            .flatMap(row => row.type === 'batch' ? row.batch.display.map(item => item.event) : [])
            .filter(event => event.type === 'message.user' && event.messageId === id);
          writeFileSync('before-vendor', JSON.stringify(entries));
          if (existsSync('resume-pending'))
            say({ type: 'resume-status', status: 'confirmed' });
        } finally { db.close(); }
      }
      if (!introduced && (id === 'opening' || command.text === 'remember papaya' || command.text.includes('[End of the earlier conversation.'))) {
        introduced = true;
        say({ type: 'vendor-session', handle: 'vendor-' + process.pid });
      }
      if (prompt.startsWith('gated opening') || prompt === 'reject opening') {
        writeFileSync('agent-opening', id);
        let requested = false;
        const gate = setInterval(() => {
          if (command.text.endsWith('with background start') && existsSync('start-unrelated-turn') && !existsSync('unrelated-started')) {
            writeFileSync('unrelated-started', '');
            say({ type: 'start', turn: 'unrelated-background' });
            if (!existsSync('keep-unrelated-open')) say({ type: 'end', turn: 'unrelated-background', settled: false });
          }
          if (!requested && command.text.endsWith('with requests') && existsSync('open-gap-requests')) {
            requested = true;
            say({ type: 'raw', text: 'open-background-form' });
            say({ type: 'raw', text: 'helper-tool-request' });
          }
          if (!existsSync('finish-opening')) return;
          clearInterval(gate);
          if (command.text === 'reject opening') {
            say({ type: 'raw', text: 'reject-prompt:' + id });
          } else {
            say({ type: 'start', turn: id, commandId: id });
            if (existsSync('end-after-opening')) say({ type: 'end', turn: id, settled: true });
            if (existsSync('exit-after-opening')) setImmediate(() => process.exit(0));
          }
        }, 10);
        return;
      }
      if (prompt === 'loses conversation') {
        process.stdout.write([
          { type: 'start', turn, commandId: id },
          { type: 'end', turn, settled: true },
          missing
        ].map(entry => JSON.stringify(entry)).join('\\n') + '\\n');
        return;
      }
      say({ type: 'start', turn, commandId: id });
      say({ type: 'raw', text: 'diagnostic' });
      if (prompt.startsWith('compaction ')) {
        if (prompt !== 'compaction orphan')
          say({ type: 'raw', text: 'compaction-start' });
        if (prompt === 'compaction die') return;
        if (prompt === 'compaction late') {
          const endTurn = setInterval(() => {
            if (!existsSync('finish-turn')) return;
            clearInterval(endTurn);
            say({ type: 'end', turn, settled: false });
            const finishCompaction = setInterval(() => {
              if (!existsSync('finish-compaction')) return;
              clearInterval(finishCompaction);
              say({ type: 'raw', text: 'compaction-end' });
            }, 10);
          }, 10);
          return;
        }
        say({ type: 'raw', text: 'compaction-end' });
        say({ type: 'end', turn, settled: false });
        return;
      }
      if (prompt.startsWith('open tool ')) {
        const kind = prompt.endsWith('host') ? 'host' : 'command';
        const helperId = prompt.endsWith('helper') ? 'fixture-helper' : undefined;
        if (helperId) say({ type: 'event', item: 'tool-helper', event: { type: 'helper.started', helperId, turnId: turn } });
        say({ type: 'event', item: 'open-tool', event: { type: 'tool.started', toolCallId: 'open-tool', name: 'one', input: '', kind, ...(kind === 'host' ? { nativeName: 'one' } : {}), turnId: turn, helperId } });
        if (kind === 'host') say({ type: 'raw', text: 'exit-host-tool' });
        else for (const [index, text] of ['partial ', 'output'].entries())
          say({ type: 'event', item: 'partial-' + index, event: { type: 'tool.output', toolCallId: 'open-tool', text, turnId: turn, helperId } });
        return;
      }
      if (command.text.startsWith('helper tool')) {
        if (command.text === 'helper tool after') say({type:'end', turn, settled:false});
        say({type:'raw', text:'helper-tool-request'});
        return;
      }
      if (prompt === 'finishes on its own') {
        const gate = setInterval(() => {
          if (!existsSync('finish-autonomous')) return;
          clearInterval(gate);
          say({ type: 'end', turn, settled: true });
          writeFileSync('autonomous-ended', '');
          if (pendingSteer) say({ type: 'steer-result', id: pendingSteer + ':missed' });
        }, 10);
      }
      if (prompt === 'exit while detached') {
        const gate = setInterval(() => {
          if (!existsSync('exit-agent')) return;
          clearInterval(gate);
          say({ type: 'final', item: 'last-output', event: { type: 'text.completed', turnId: turn, text: 'final detached output' } });
          process.stdout.write(JSON.stringify({ type: 'end', turn, settled: true }) + '\\n',
            () => process.exit(0));
        }, 10);
      }
      if (command.text.startsWith('queue report') || command.text === 'remember papaya' ||
          command.text === 'missed-on-close' ||
          command.text.includes('[End of the earlier conversation.')) {
        say({ type: 'end', turn, settled: true });
      }
      if (command.text === 'wait for consumer tool') say({ type: 'request', id: 'waiting-tool', turn });
      if (command.text === 'ask in turn') say({ type: 'raw', text: 'ask-in-turn' });
      if (command.text === 'ask three') say({ type: 'raw', text: 'ask-three' });
      if (command.text === 'approve in turn') say({ type: 'raw', text: 'approve-in-turn' });
      if (command.text === 'approve then exit')
        process.stdout.write(JSON.stringify({ type: 'raw', text: 'arm-approve-on-exit' }) + '\\n', () => process.exit(0));
    } else if (command.type === 'steer') {
      if (command.text === 'silent steer') {
        writeFileSync('steer-entered', id);
      } else if (command.text === 'missed-on-close') {
        pendingSteer = id;
        writeFileSync('steer-entered', id);
      } else if (command.text === 'missed follow-up') {
        say({ type: 'end', turn, settled: true });
        say({ type: 'steer-result', id: id + ':missed' });
      } else {
        say({ type: 'steer-result', id });
        say({ type: 'steer-delivered', id });
        if (command.text === 'withdraw-approval') say({ type: 'raw', text: 'withdraw' });
      }
    } else if (command.type === 'fork') {
      appendFileSync('fork-writes', id + '\\n');
      say({ type: 'fork-result', id, handle: 'fixture-fork' });
    } else if (command.type === 'set-model') {
      writeFileSync('selected-permission', command.settings.settings.permission ?? '');
      say({ type: 'raw', text: 'settings-applied', id, reported: command.settings });
    } else if (command.type === 'tool-result') {
      appendFileSync('tool-replies', JSON.stringify(command.result) + '\\n');
      if (!prompt.startsWith('helper tool') && prompt !== 'gated opening with requests') say({ type: 'end', turn, settled: true });
    } else if (command.type === 'answer' || command.type === 'reply') {
      if (command.request === 'background-form') {
        appendFileSync('background-replies', JSON.stringify(command.answer) + '\\n');
        if (command.answer.response === 'invalid') {
          say({
            type: 'disposition',
            request: command.request,
            status: 'rejected',
            failure: { code: 'form-invalid', message: 'The form was refused.', detail: { invalid: ['details'] } }
          });
        } else {
          const responseGate = setInterval(() => {
            if (!existsSync('allow-form-response')) return;
            clearInterval(responseGate);
            process.stdout.write(JSON.stringify({
              type: 'disposition', request: command.request, status: 'accepted'
            }) + '\\n', () => writeFileSync('form-response-sent', ''));
          }, 10);
        }
        return;
      }
      if (command.request === 'async:fixture') {
        writeFileSync('question-answer', JSON.stringify(command.reply));
        turn = 'question-continuation';
        say({ type: 'start', turn, commandId: id });
        say({ type: 'raw', text: 'answer-after-turn' });
        say({ type: 'end', turn, settled: true });
        return;
      }
      if (id === 'held-answer') {
        writeFileSync('answer-entered', id);
        return;
      }
      if (command.request === 'in-turn-question')
        appendFileSync('text-question-replies', JSON.stringify(command.reply) + '\\n');
      if (command.request === 'three-question') {
        appendFileSync('question-replies', JSON.stringify(command.reply) + '\\n');
        say({ type: 'raw', text: 'answered-three' });
        say({ type: 'end', turn, settled: true });
        return;
      }
      say({ type: 'disposition', request: command.request, status: 'accepted' });
      say({ type: 'event', item: id, text: 'approved' });
      say({ type: 'end', turn, settled: true });
    } else if (command.type === 'set-goal') {
      appendFileSync('goal-writes', id + '\\n');
      say({ type: 'raw', text: 'goal-reply', id });
    } else if (command.type === 'interrupt') {
      appendFileSync('interrupt-writes', turn + '\\n');
      if (prompt.startsWith('gated opening')) writeFileSync('opening-interrupted', turn);
      if (pendingSteer !== undefined) {
        say({ type: 'steer-result', id: pendingSteer + ':missed' });
        pendingSteer = undefined;
      }
      const completion = { type: 'end', turn, settled: turn !== 'unrelated-turn' };
      if (prompt === 'quit-no-reply') {
        writeFileSync('quit-reason', command.reason);
        return;
      }
      if (prompt === 'initial work') {
        const gate = setInterval(() => {
          if (!existsSync('finish-stop')) return;
          clearInterval(gate);
          say(completion);
        }, 10);
      } else say(completion);
    }
  });
`

const cleanupFixture = async (base: string): Promise<void> => {
  const entries = await readdir(join(base, 'data', 'sessions'), {
    recursive: true,
    withFileTypes: true
  }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isFile() || entry.name !== 'keeper.json') continue
    const client = await connectKeeper(entry.parentPath).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return null
      throw error
    })
    if (client === null) continue
    await stopTestKeeper(client, 100)
  }
  await rm(base, { recursive: true, force: true, maxRetries: 5 })
}

const fixture = async () => {
  if (keeperBinary === null)
    throw new Error('Keeper test binary is unavailable.')
  const base = await mkdtemp(join(testTempRoot(), 'hyper-interface-'))
  onTestFinished(() => cleanupFixture(base), 30_000)
  const dataDirectory = join(base, 'data')
  const bundle = fakeProvider()
  bundle.agent.launchSpec = input => ({
    command: process.execPath,
    args: ['-e', agent, input.mode],
    cwd: base,
    channels: [{ id: stdioChannel, type: 'stdio' }],
    env: testAgentEnvironment()
  })
  bundle.agent.driver.encode = (_state, command, id) =>
    command.type === 'set-model'
      ? [
          {
            note: {
              type: 'fixture-settings',
              model: String(command.settings['model']),
              settings: command.settings['settings'] as never
            }
          }
        ]
      : [
          {
            connection: stdio,
            bytes: Buffer.from(`${JSON.stringify({ command, id })}\n`)
          }
        ]
  const apply = bundle.agent.fold.apply
  const activeByState = new WeakMap<object, string>()
  const approveOnExit = new WeakSet<object>()
  /** The fold's own approval.requested and its request, as Claude and Codex emit them. */
  const inTurnApproval = (
    state: object,
    open: Map<RequestId, string>,
    context: { anchorAt: (offset: number) => MessageAnchor; startByte: number }
  ): FoldOutput<null>[] => {
    // As Claude and Codex do: the fold's own approval.requested, in the same batch.
    const request = 'in-turn-approval' as RequestId
    const turnId = activeByState.get(state) ?? null
    if (turnId !== null) open.set(request, turnId)
    return [
      {
        type: 'event',
        key: sourceKey({
          anchor: context.anchorAt(context.startByte),
          kind: 'approval.requested',
          vendorId: request
        }),
        event: {
          type: 'approval.requested',
          approvalId: request,
          subject: { kind: 'command', command: 'in turn' },
          choices: [
            {
              id: 'allow',
              origin: 'request',
              effect: 'approve',
              scope: 'once',
              contentSchema: { type: 'object' }
            },
            {
              id: 'deny',
              origin: 'request',
              effect: 'decline',
              scope: 'once',
              takesNote: true
            }
          ],
          ...(turnId === null ? {} : { turnId })
        }
      },
      {
        type: 'request-opened',
        request,
        what: {
          kind: 'approval',
          origin: { turnId, helperId: null, caller: null },
          subject: {
            subject: { kind: 'command', command: 'in turn' },
            choices: [
              {
                id: 'allow',
                origin: 'request',
                effect: 'approve',
                scope: 'once',
                contentSchema: { type: 'object' }
              },
              {
                id: 'deny',
                origin: 'request',
                effect: 'decline',
                scope: 'once',
                takesNote: true
              }
            ]
          }
        }
      }
    ]
  }

  bundle.agent.fold.apply = (state, entry, context) => {
    const result = apply(state, entry, context)
    // The request is known exactly when the pump learns the agent exited.
    if (entry.kind === 'exit' && approveOnExit.has(state))
      return {
        ...result,
        out: [
          ...result.out,
          ...inTurnApproval(state, result.state.open, context)
        ]
      }
    if (entry.kind === 'note') {
      const recorded = JSON.parse(Buffer.from(entry.bytes).toString())
      if (recorded.note?.type === 'fixture-settings')
        return {
          ...result,
          out: [
            ...result.out,
            {
              type: 'settings-result',
              commandId: recorded.commandId,
              result: {
                kind: 'applied',
                reported: {
                  model: recorded.note.model,
                  settings: recorded.note.settings
                }
              }
            }
          ]
        }
    }
    return {
      state: result.state,
      out: result.out.flatMap<FoldOutput<null>>(item => {
        if (item.type === 'turn-started') activeByState.set(state, item.turnId)
        if (item.type === 'request-opened' && item.what.kind === 'approval') {
          const turnId = activeByState.get(state) ?? null
          if (turnId !== null) result.state.open.set(item.request, turnId)
          return [
            {
              ...item,
              what: { ...item.what, origin: { ...item.what.origin, turnId } }
            }
          ]
        }
        const control =
          item.type === 'raw'
            ? Reflect.get(Object(item.frame), 'text')
            : undefined
        if (control === 'finish-before-problem')
          return [
            {
              type: 'turn-ended',
              turnId: 'failed-before-problem',
              settled: false
            },
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: 'turn.completed'
              }),
              event: {
                type: 'turn.completed',
                turnId: 'failed-before-problem',
                outcome: 'failed',
                error: 'The turn failed before the protocol error.'
              }
            },
            {
              type: 'problem',
              failure: {
                code: 'fixture-problem',
                message: 'The fixture protocol failed.'
              },
              options: ['restart-agent']
            }
          ]
        if (control?.startsWith('invalid-display-'))
          return [
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: 'notice',
                vendorId: control
              }),
              event: { type: 'notice' }
            }
          ]
        if (control === 'compaction-start' || control === 'compaction-end') {
          const start = control === 'compaction-start'
          const type = start ? 'compaction.started' : 'compaction.finished'
          return [
            item,
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: type,
                vendorId: 'attempt'
              }),
              event: {
                type,
                attemptId: 'compaction:fixture/attempt',
                turnId: 'compacting',
                ...(start ? {} : { outcome: 'completed', message: null })
              }
            }
          ]
        }
        if (control?.startsWith('reject-prompt:'))
          return [
            item,
            {
              type: 'prompt-rejected',
              commandId: control.slice('reject-prompt:'.length)
            }
          ]
        if (control === 'exit-host-tool')
          return [
            {
              type: 'request-opened',
              request: 'exit-host-tool' as RequestId,
              what: {
                kind: 'tool-call',
                origin: {
                  turnId: activeByState.get(state) ?? null,
                  helperId: null,
                  caller: null
                },
                callId: 'open-tool',
                tool: 'one',
                schemaVersion: 1,
                input: {}
              }
            }
          ]
        if (control === 'helper-tool-request')
          return [
            item,
            {
              type: 'request-opened',
              request: 'helper-tool-request' as RequestId,
              what: {
                kind: 'tool-call',
                origin: { turnId: null, helperId: 'helper-1', caller: null },
                callId: 'call-1',
                tool: 'fixture',
                schemaVersion: 1,
                input: {}
              }
            }
          ]
        if (control === 'open-background-form')
          return [
            item,
            {
              type: 'request-opened',
              request: 'background-form' as RequestId,
              what: {
                kind: 'approval',
                origin: {
                  turnId: null,
                  helperId: 'background-helper',
                  caller: null
                },
                subject: {
                  subject: { kind: 'command', command: 'helper form' },
                  choices: []
                }
              }
            }
          ]
        if (control === 'goal-reply' && item.type === 'raw') {
          return [
            {
              type: 'goal-result',
              commandId: (item.frame as { id: string }).id,
              result: { goal: null, turnId: null }
            }
          ]
        }
        if (control === 'settings-applied' && item.type === 'raw') {
          const frame = item.frame as {
            id: string
            reported: { model: string; settings: Record<string, string> }
          }
          return [
            {
              type: 'settings-result',
              commandId: frame.id,
              result: { kind: 'applied', reported: frame.reported }
            }
          ]
        }
        if (control === 'approve-in-turn')
          return inTurnApproval(state, result.state.open, context)
        if (control === 'arm-approve-on-exit') {
          approveOnExit.add(state)
          return []
        }
        if (control === 'answered-three') {
          const request = 'three-question' as RequestId
          return [
            { type: 'request-closed', request, how: 'answered' },
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: 'question.answered'
              }),
              event: {
                type: 'question.answered',
                questionId: request,
                ...(activeByState.get(state) === undefined
                  ? {}
                  : { turnId: activeByState.get(state) })
              }
            }
          ]
        }
        if (control === 'ask-in-turn' || control === 'ask-three') {
          const three = control === 'ask-three'
          const request = (
            three ? 'three-question' : 'in-turn-question'
          ) as RequestId
          const turnId = activeByState.get(state) ?? null
          const question: AskEvent = {
            type: 'question' as const,
            questionId: request,
            questions: three
              ? [
                  {
                    id: 'fruit',
                    text: 'Which fruit?',
                    options: [{ label: 'Apple' }, { label: 'Pear' }],
                    multiSelect: false,
                    allowsText: true
                  },
                  {
                    id: 'days',
                    text: 'Which days?',
                    options: [
                      { label: 'Mon' },
                      { label: 'Tue' },
                      { label: 'Wed' }
                    ],
                    multiSelect: true,
                    allowsText: false
                  },
                  {
                    id: 'name',
                    text: 'Your name?',
                    options: [],
                    multiSelect: false,
                    allowsText: true
                  }
                ]
              : [
                  {
                    id: '1',
                    text: 'Which answer?',
                    options: [],
                    multiSelect: false,
                    allowsText: true
                  }
                ],
            request: { fixture: control },
            ...(turnId === null ? {} : { turnId })
          }
          return [
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: question.type
              }),
              event: question
            },
            {
              type: 'request-opened',
              request,
              what: {
                kind: 'question',
                origin: { turnId, helperId: null, caller: null },
                question
              }
            }
          ]
        }
        if (control === 'ask-after-turn' || control === 'answer-after-turn') {
          const request = 'async:fixture' as RequestId
          if (control === 'ask-after-turn') {
            const question: AskEvent = {
              type: 'question' as const,
              questionId: request,
              questions: [
                {
                  id: '1',
                  text: 'Which answer?',
                  options: [],
                  multiSelect: false,
                  allowsText: true
                }
              ],
              request: {}
            }
            return [
              {
                type: 'request-opened',
                request,
                what: {
                  kind: 'question',
                  origin: { turnId: null, helperId: null, caller: null },
                  question
                }
              },
              {
                type: 'event',
                key: sourceKey({
                  anchor: context.anchorAt(context.startByte),
                  kind: question.type
                }),
                event: question
              }
            ]
          }
          return [
            { type: 'request-closed', request, how: 'answered' },
            {
              type: 'event',
              key: sourceKey({
                anchor: context.anchorAt(context.startByte),
                kind: 'question.answered'
              }),
              event: {
                type: 'question.answered',
                questionId: request,
                text: 'yes'
              }
            }
          ]
        }
        if (control === 'withdraw') {
          const closed = Array.from(result.state.open.keys(), request => ({
            type: 'request-closed' as const,
            request,
            how: 'abandoned' as const
          }))
          result.state.open.clear()
          return closed
        }
        if (item.type === 'steer-result') {
          const [commandId, outcome] = item.commandId.split(':')
          if (commandId !== undefined && outcome === 'missed')
            return [{ ...item, commandId, outcome }]
        }
        if (
          item.type === 'event' &&
          Reflect.get(item.event, 'text') === 'answer to ask'
        ) {
          return [
            {
              ...item,
              event: {
                type: 'text.completed',
                text: 'answer to ask',
                turnId: item.vendorItemId,
                itemId: 'ask-reply'
              }
            }
          ]
        }
        if (item.type === 'event' && item.event.type === 'text')
          return [{ ...item, event: { ...item.event, type: 'text.completed' } }]
        if (item.type !== 'turn-started' && item.type !== 'turn-ended')
          return [item]
        const kind =
          item.type === 'turn-started' ? 'turn.started' : 'turn.completed'
        return [
          item,
          {
            type: 'event' as const,
            key: sourceKey({
              anchor: context.anchorAt(context.startByte),
              kind,
              vendorId: item.turnId
            }),
            event: {
              type: kind,
              turnId: item.turnId,
              ...(kind === 'turn.completed'
                ? item.turnId === 'lost-turn'
                  ? { outcome: 'failed', error: missingMessage }
                  : { outcome: 'completed' }
                : {}),
              ...(kind === 'turn.started' && item.turnId === 'vendor-background'
                ? { startedBy: { kind: 'vendor' } }
                : {})
            }
          }
        ]
      })
    }
  }
  const options = {
    dataDirectory,
    socketRoot: testSocketRoot(base, 'sockets'),
    keeperBinary,
    providers: [bundle]
  }
  return { base, dataDirectory, options, bundle }
}

const serviceFor = (
  id: string,
  support: ProviderSupport,
  modelOptions: () => SelectOption[] = () => []
) =>
  ({
    ...createCodexServices({ clientName: 'interface-fixture' }),
    support,
    parseModelId: undefined,

    id,
    models: {
      catalogue: async () =>
        catalogueSchema.parse({
          provider: id,
          plan: null,
          fetchedAt: 1,
          models: ['old', 'new', 'refuse', 'fake-model'].map(model => ({
            id: model,
            maker: 'Test',
            family: null,
            version: null,
            displayName: model,
            contextWindow: null,
            options: modelOptions()
          }))
        })
    }
  }) satisfies ServiceFixture

const appTools = {
  name: 'host-test',
  tools: [
    { name: 'one', description: 'Fixture tool', input: z.object({}) },
    { name: 'two', description: 'Another fixture tool', input: z.object({}) }
  ],
  helpers: 'allow' as const,
  call: async () => ({ text: 'ok' })
}

test
  .skipIf(keeperBinary === null)
  .each(['no stop', 'repair', 'ready', 'failure'] as const)(
  'a send is durable while attachment waits for repair (%s)',
  async scenario => {
    const { base, dataDirectory, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    const session = await manager.startSession({
      sessionId: 'repair-before-send',
      provider: bundle.id,
      model: 'fake-model',
      folder: base,
      commandId: 'start-repair-fixture',
      prompt: ''
    })
    await manager.detach()
    const directory = join(dataDirectory, 'sessions', session.sessionId)
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      deferHistoryRepair(db, 'grok-finished-tools')
    } finally {
      db.close()
    }
    const repair = Promise.withResolvers<boolean>()
    const repairStarted = Promise.withResolvers<void>()
    const runRepair = vi
      .spyOn(DurableSessionStore.prototype, 'repairSavedHistory')
      .mockImplementation(() => {
        repairStarted.resolve()
        return repair.promise
      })
    const writes = vi.spyOn(bundle.agent.driver, 'encode')
    const ready = Promise.withResolvers<void>()
    const dispatch = Promise.withResolvers<void>()
    const openHost = keeperHost.createKeeperHost
    const appended: unknown[] = []
    const pauseDispatch = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        const host = openHost(input)
        return {
          ...host,
          appendHistory(input) {
            const result = host.appendHistory(input)
            appended.push(...input.entries)
            return result
          },
          async ensureAgent(...args) {
            const result = await host.ensureAgent(...args)
            if (scenario === 'ready' && 'ok' in result) {
              ready.resolve()
              await dispatch.promise
            }
            return result
          }
        }
      })
    const reopened = await createSessionManager(options)
    const send = {
      ...session,
      commandId: 'send-during-repair',
      prompt: 'after repair',
      queue: false
    }
    const promptWrites = () =>
      writes.mock.calls.filter(([, command]) => command.type === 'prompt')
    try {
      const sending = reopened.send(send)
      await expect(sending).resolves.toBe('queued')
      await repairStarted.promise
      const store = DurableSessionStore.open(directory)
      try {
        expect(store.commandEvents(send.commandId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'command',
              command: 'send',
              state: 'intent'
            }),
            expect.objectContaining({ type: 'message.queued', actNow: true })
          ])
        )
      } finally {
        store.close()
      }
      expect(promptWrites()).toHaveLength(0)
      if (scenario === 'failure') {
        repair.reject(new Error('fixture repair failure'))
        await vi.waitFor(() =>
          expect(appended).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId: send.commandId,
              outcome: 'failed',
              failure: expect.objectContaining({
                message: expect.stringContaining('fixture repair failure')
              })
            })
          )
        )
        expect(runRepair).toHaveBeenCalledTimes(1)
        expect(promptWrites()).toHaveLength(0)
        return
      }
      if (scenario === 'repair' || scenario === 'ready') {
        if (scenario === 'ready') {
          repair.resolve(false)
          await ready.promise
        }
        const stopping = reopened.stop({
          ...session,
          commandId: 'stop-during-repair'
        })
        repair.resolve(false)
        dispatch.resolve()
        await expect(stopping).resolves.toBe('stopped')
        expect(promptWrites()).toHaveLength(0)
        await reopened.releaseQueue({
          ...session,
          commandId: 'release-after-repair'
        })
      } else {
        repair.resolve(false)
      }
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await reopened.read(session, entry => {
          entries.push(entry)
        })
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: 'message.resolved',
            messageId: send.commandId,
            outcome: 'delivered'
          })
        )
      })
      await expect(reopened.send(send)).resolves.toBe('queued')
      expect(promptWrites()).toHaveLength(1)
    } finally {
      repair.resolve(false)
      dispatch.resolve()
      await reopened.close()
      pauseDispatch.mockRestore()
      runRepair.mockRestore()
      writes.mockRestore()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'another session can read while a queued send keeps refusing',
  async () => {
    const { base, options, bundle } = await fixture()
    const openHost = keeperHost.createKeeperHost
    let attempts = 0
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        const host = openHost(input)
        return {
          ...host,
          async send(command) {
            if (command.sessionId !== 'blocked' || !command.queued)
              return host.send(command)
            attempts++
            return {
              delivery: 'not-written',
              refused: {
                code: attempts < 8 ? 'question-open' : 'provider-unavailable',
                message: 'Refused by the fixture.'
              }
            }
          }
        }
      })
    const manager = await createSessionManager(options)
    try {
      const start = { provider: bundle.id, model: 'fake-model', folder: base }
      const blocked = await manager.startSession({
        ...start,
        sessionId: 'blocked',
        commandId: 'start-blocked',
        prompt: ''
      })
      const other = await manager.startSession({
        ...start,
        sessionId: 'other',
        commandId: 'start-other',
        prompt: 'another session'
      })
      await expect(
        manager.send({
          ...blocked,
          commandId: 'queued',
          prompt: 'keeps refusing',
          queue: true
        })
      ).resolves.toBe('queued')
      await vi.waitFor(() => expect(attempts).toBeGreaterThan(0))
      const entries: PublicEntry[] = []
      await manager.read(other, entry => {
        entries.push(entry)
      })
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'message.user',
          text: 'another session'
        })
      )
      expect(attempts).toBeLessThan(8)
    } finally {
      await manager.close()
      spy.mockRestore()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'session diagnostics retain the provider and original error',
  async () => {
    const { base, options, bundle } = await fixture()
    const originalCreate = keeperHost.createKeeperHost
    let hooks: keeperHost.KeeperHostOptions | undefined
    let liveId:
      | Parameters<NonNullable<keeperHost.KeeperHostOptions['onFailure']>>[0]
      | undefined
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        hooks = input
        return originalCreate({
          ...input,
          onLive(id, seq) {
            liveId = id
            input.onLive?.(id, seq)
          }
        })
      })
    const report = vi.fn()
    const manager = await createSessionManager({ ...options, report })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'fixture'
      })
      await vi.waitFor(() => expect(liveId).toBeDefined())
      const error = new Error('original tool error')
      if (liveId === undefined) throw new Error('Missing live session.')
      if (hooks?.onFailure === undefined)
        throw new Error('Missing failure hook.')
      hooks.onFailure(
        liveId,
        { code: 'fixture', message: 'fixture failure' },
        { provider: bundle.id, error, options: ['restart-agent'] }
      )
      expect(report).toHaveBeenCalledWith({
        message: 'fixture failure',
        sessionId: session.sessionId,
        provider: bundle.id,
        error
      })
    } finally {
      await manager.stopEverything()
      await manager.close()
      spy.mockRestore()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'subscription callback errors retain session and original error',
  async () => {
    const { base, options, bundle } = await fixture()
    const report = vi.fn()
    const manager = await createSessionManager({ ...options, report })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const error = new Error('listener failed')
      const onDrop = vi.fn()
      await manager.subscribe({ ...session, after: null, onDrop }, () => {
        throw error
      })
      await vi.waitFor(() => expect(onDrop).toHaveBeenCalled())
      const diagnostic = report.mock.calls.find(
        ([value]) => value.error === error
      )?.[0]
      expect(diagnostic).toMatchObject({
        message: 'listener failed',
        sessionId: session.sessionId
      })
      expect(diagnostic?.error).toBe(error)
    } finally {
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'reattach persists a detached agent’s final output and stops its keeper',
  async () => {
    const { base, dataDirectory, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'exit while detached',
        commandId: 'detached-exit'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(input)).activeTurnId).toBe(
          'detached-exit'
        )
      )
      const directory = join(dataDirectory, 'sessions', input.sessionId)
      const keeper = await connectKeeper(directory)
      if (keeper === null) throw new Error('Missing keeper fixture.')
      const socket = keeper.descriptor.socketPath
      try {
        await manager.detach()
        await manager.close()
        await writeFile(join(base, 'exit-agent'), '')
        await vi.waitFor(async () =>
          expect((await keeper.identify()).child).toBeNull()
        )
      } finally {
        keeper.close()
      }
      const pause = pauseStartupReplay(input.sessionId)
      const caughtUp = vi.fn()
      try {
        manager = await createSessionManager({
          ...options,
          onCaughtUp: caughtUp
        })
        await pause.entered
        expect(await manager.getSession(input)).toMatchObject({
          catchingUp: true
        })
        const stopping = manager.stop({
          ...input,
          commandId: 'stop-after-detached-exit'
        })
        const stopped = expect(stopping).resolves.toBe('idle')
        pause.finish('resume')
        await stopped
        expect(caughtUp).toHaveBeenCalledExactlyOnceWith(input)
        expect((await manager.getSession(input)).catchingUp).toBeUndefined()
        const entries: PublicEntry[] = []
        await manager.read(input, entry => {
          entries.push(entry)
        })
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: 'text.completed',
            text: 'final detached output'
          })
        )
      } finally {
        pause.finish('resume')
        pause.restore()
      }
      await vi.waitFor(async () =>
        expect(stat(socket)).rejects.toMatchObject({ code: 'ENOENT' })
      )
    } finally {
      await manager.close()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'detach leaves a running consumer tool alone and reattaches with one error reply',
  async () => {
    const { base, options, bundle } = await fixture()
    const toolOptions = {
      ...options,
      hostTools: {
        name: 'app',
        helpers: 'allow' as const,
        tools: [{ name: 'test', description: 'test', input: z.object({}) }],
        call: async () => ({ text: 'unused' })
      }
    }
    const called = Promise.withResolvers<AbortSignal>()
    const pending = Promise.withResolvers<{ text: string; failed: boolean }>()
    const runTool = vi.fn(async (_session, _id, _what, signal: AbortSignal) => {
      called.resolve(signal)
      return pending.promise
    })
    const openHost = keeperHost.createKeeperHost
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => openHost({ ...input, runTool }))
    let manager = await createSessionManager(toolOptions)
    const replies = async () => {
      const text = await readFile(join(base, 'tool-replies'), 'utf8')
      return text
        .trimEnd()
        .split('\n')
        .map(line => JSON.parse(line))
    }
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'wait for consumer tool',
        hostTools: ['test']
      })
      const signal = await called.promise
      const pid = (await manager.getSession(input)).process?.pid
      await expect(manager.detach()).resolves.toBeUndefined()
      expect(signal.aborted).toBe(false)
      await expect(manager.detach()).rejects.toMatchObject({
        kind: 'hyper-unavailable'
      })
      await manager.close()
      manager = await createSessionManager(toolOptions)
      expect((await manager.getSession(input)).process?.pid).toBe(pid)
      await vi.waitFor(async () =>
        expect((await manager.getSession(input)).state).toBe('idle')
      )
      pending.resolve({ text: 'late answer', failed: false })
      await manager.detach()
      await manager.close()
      manager = await createSessionManager(toolOptions)
      expect(runTool).toHaveBeenCalledTimes(1)
      expect(await replies()).toEqual([
        { text: 'No answer came from the consumer tool.', failed: true }
      ])
    } finally {
      pending.resolve({ text: 'cleanup', failed: false })
      await manager.close()
      spy.mockRestore()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  '1.17 stop, stopEverything, cutOffAt, and close',
  async () => {
    const { base, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        sessionId: 'cutoff',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        commandId: 'initial'
      })
      const ends = async () => {
        const result: Extract<PublicEntry, { type: 'turn.completed' }>[] = []
        await manager.read(input, entry => {
          if (entry.type === 'turn.completed') result.push(entry)
        })
        return result
      }
      await expect(manager.stop({ ...input, commandId: 'idle' })).resolves.toBe(
        'idle'
      )
      await manager.send({
        queue: false,
        ...input,
        commandId: 'first',
        prompt: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(input)).activeTurnId).toBe('first')
      )
      await expect(
        manager.stop({ ...input, commandId: 'act-now-stop' })
      ).resolves.toBe('stopped')
      await vi.waitFor(async () => expect(await ends()).toHaveLength(1))
      expect((await ends())[0]).not.toHaveProperty('cutOffAt')

      await manager.send({
        queue: false,
        ...input,
        commandId: 'quit-turn',
        prompt: 'quit-no-reply'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(input)).activeTurnId).toBe('quit-turn')
      )
      let startedAt: number | undefined
      await manager.read(input, entry => {
        if (entry.type === 'message.user' && entry.messageId === 'quit-turn')
          startedAt = entry.at
      })
      expect(startedAt).toBeDefined()
      await Promise.all([manager.stopEverything(), manager.stopEverything()])
      const quit = (await ends()).at(-1)
      expect(quit).toMatchObject({
        turnId: 'quit-turn',
        outcome: 'stopped',
        cutOffAt: quit?.at
      })
      expect((await manager.getSession(input)).lastTurn).toEqual(quit)
      expect((await manager.getSession(input)).process).toBeNull()
      await manager.close()
      manager = await createSessionManager(options)
      expect(await manager.leftAtOpen()).toEqual([
        {
          ...input,
          lastTurn: { startedAt, endedAt: quit?.at, cutOffAt: quit?.at }
        }
      ])
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  '1.27 One act-now prompt writes one message.user before the vendor is asked',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        sessionId: 'intent-proof',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const send = {
        ...input,
        commandId: 'message',
        prompt: 'inspect message journal',
        queue: false,
        metadata: { note: 'A note.' }
      }
      await manager.send(send)
      await vi.waitFor(async () => {
        const before = await readFile(join(base, 'before-vendor'), 'utf8')
        expect(JSON.parse(before)).toEqual([
          expect.objectContaining({
            type: 'message.user',
            text: send.prompt,
            metadata: send.metadata,
            messageId: send.commandId,
            steer: false
          })
        ])
      })
      await expect(manager.send(send)).resolves.toBe('handed-over')
      const entries: PublicEntry[] = []
      await manager.read(input, entry => {
        entries.push(entry)
      })
      expect(
        entries.filter(entry => entry.type === 'message.user')
      ).toHaveLength(1)
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'a kind the provider does not take is refused before anything is recorded or queued',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        sessionId: 'kinds',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const entries = async () => {
        const rows: PublicEntry[] = []
        await manager.read(input, entry => {
          rows.push(entry)
        })
        return rows
      }
      const before = await entries()
      const refusal = {
        kind: 'unsupported-by-provider',
        capability: 'messageRoles',
        provider: bundle.id
      }
      await expect(
        manager.send({
          ...input,
          commandId: 'role',
          prompt: 'x',
          role: 'system'
        })
      ).rejects.toMatchObject(refusal)
      await expect(
        manager.send({
          ...input,
          commandId: 'role-now',
          prompt: 'x',
          role: 'assistant',
          queue: false
        })
      ).rejects.toMatchObject(refusal)
      await expect(
        manager.startSession({
          provider: bundle.id,
          model: 'fake-model',
          folder: base,
          sessionId: 'kinds-start',
          prompt: 'x',
          role: 'system'
        })
      ).rejects.toMatchObject(refusal)
      expect(await entries()).toEqual(before)
      await expect(
        manager.getSession({ sessionId: 'kinds-start' })
      ).rejects.toThrow()
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  15_000
)

test.skipIf(keeperBinary === null)(
  'the role check also runs for a user message, so a provider that excludes user is refused on send as on start',
  async () => {
    const { base, options, bundle } = await fixture()
    // A copy: the fake provider's own support is shared by every test.
    const manager = await createSessionManager({
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, messageRoles: ['system'] } }
      ]
    })
    try {
      const input = await manager.startSession({
        sessionId: 'no-user',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        role: 'system'
      })
      const before: PublicEntry[] = []
      await manager.read(input, entry => {
        before.push(entry)
      })
      await expect(
        manager.send({ ...input, commandId: 'plain', prompt: 'hello' })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'messageRoles'
      })
      const after: PublicEntry[] = []
      await manager.read(input, entry => {
        after.push(entry)
      })
      expect(after).toEqual(before)
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  15_000
)

test.skipIf(keeperBinary === null)(
  '1.25 A vendor-started turn / 3.2 A message sent now steers a vendor-started turn, and a queued one waits',
  async () => {
    const { base, options, bundle } = await fixture()
    await writeFile(join(base, 'vendor-turn'), '')
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      vendorTurns: true
    })
    const manager = await createSessionManager({
      ...options,
      providers: [withTestServices(options.providers[0]!, service)]
    })
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await vi.waitFor(async () =>
        expect(await manager.getSession(input)).toMatchObject({
          state: 'working',
          activeTurnId: 'vendor-background'
        })
      )
      await expect(
        manager.send({
          ...input,
          queue: true,
          commandId: 'queued',
          prompt: 'report'
        })
      ).resolves.toBe('queued')
      await expect(
        manager.send({
          queue: false,
          ...input,
          commandId: 'act-now',
          prompt: 'also this'
        })
      ).resolves.toBe('steered')
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(input, entry => {
          entries.push(entry)
        })
        expect(entries.filter(entry => entry.type === 'turn.started')).toEqual([
          expect.objectContaining({
            turnId: 'vendor-background',
            startedBy: { kind: 'vendor' }
          })
        ])
        const messages = entries.filter(entry => entry.type === 'message.user')
        expect(messages).toEqual([
          expect.objectContaining({ messageId: 'act-now', steer: true })
        ])
        expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
          false
        )
        expect((await manager.getSession(input)).activeTurnId).toBe(
          'vendor-background'
        )
      })
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  '3.6 Stop holds queued messages until releaseQueue (a start already opening)',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await manager.send({
        ...input,
        commandId: 'opening',
        prompt: 'gated opening',
        queue: true
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      await manager.send({
        ...input,
        commandId: 'later',
        prompt: 'queue report later',
        queue: true
      })
      const stopped = manager.stop({ ...input, commandId: 'stop-opening' })
      await writeFile(join(base, 'finish-opening'), '')
      await expect(stopped).resolves.toBe('stopped')
      const reads = async () => {
        const entries: PublicEntry[] = []
        await manager.read(input, entry => {
          entries.push(entry)
        })
        return entries
      }
      expect(
        (await reads()).some(
          entry => entry.type === 'message.user' && entry.messageId === 'later'
        )
      ).toBe(false)
      await expect(
        manager.releaseQueue({ ...input, commandId: 'release-opening' })
      ).resolves.toBe('released')
      await vi.waitFor(async () =>
        expect(
          (await reads()).filter(
            entry =>
              entry.type === 'message.user' && entry.messageId === 'later'
          )
        ).toHaveLength(1)
      )
    } finally {
      await writeFile(join(base, 'finish-opening'), '')
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'Stop right after an act-now send keeps the message from being written',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const sent = manager.send({
        ...input,
        commandId: 'unsent',
        prompt: 'never sent',
        queue: false
      })
      const stopped = manager.stop({ ...input, commandId: 'stop-unsent' })
      await expect(sent).rejects.toMatchObject({ kind: 'cancelled' })
      await expect(stopped).resolves.toBe('stopped')
      const entries: PublicEntry[] = []
      await manager.read(input, entry => {
        entries.push(entry)
      })
      expect(
        entries.some(
          entry => entry.type === 'message.user' && entry.messageId === 'unsent'
        )
      ).toBe(false)
      expect(existsSync(join(base, 'prompt-writes'))).toBe(false)
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'Stop with a send in flight stops the turn of a prompt written before it decides',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await manager.send({
        ...input,
        commandId: 'written',
        prompt: 'gated opening',
        queue: false
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      // Waits in the routing behind the prompt whose turn has not opened.
      const behind = manager.send({
        ...input,
        commandId: 'behind',
        prompt: 'behind',
        queue: false
      })
      const stopped = manager.stop({ ...input, commandId: 'stop-written' })
      await expect(behind).rejects.toMatchObject({ kind: 'cancelled' })
      await writeFile(join(base, 'finish-opening'), '')
      await expect(stopped).resolves.toBe('stopped')
      expect(await readFile(join(base, 'interrupt-writes'), 'utf8')).toBe(
        'written\n'
      )
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'written\n'
      )
    } finally {
      await writeFile(join(base, 'finish-opening'), '')
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'a Stop repeated after an attempt that interrupted nothing decides afresh',
  async () => {
    const { base, options, bundle } = await fixture()
    const originalCreate = keeperHost.createKeeperHost
    let failSettle = true
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        const host = originalCreate(input)
        return {
          ...host,
          appendHistory(action) {
            // The first attempt fails as it records its result.
            if (
              failSettle &&
              action.entries.some(
                value =>
                  value !== null &&
                  typeof value === 'object' &&
                  Reflect.get(value, 'command') === 'stop' &&
                  Reflect.get(value, 'state') === 'settled'
              )
            ) {
              failSettle = false
              throw new Error('fixture: the Stop failed after its intent')
            }
            return host.appendHistory(action)
          }
        }
      })
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const sent = manager.send({
        ...input,
        commandId: 'unsent',
        prompt: 'never sent',
        queue: false
      })
      void sent.catch(() => undefined)
      await expect(
        manager.stop({ ...input, commandId: 'stop-again' })
      ).rejects.toThrow('the Stop failed after its intent')
      await expect(sent).rejects.toMatchObject({ kind: 'cancelled' })
      // Its intent is saved, and no interrupt: the repeat decides afresh.
      await expect(
        manager.stop({ ...input, commandId: 'stop-again' })
      ).resolves.toBe('idle')
    } finally {
      spy.mockRestore()
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'Stop answers idle when the prompt it waited for is rejected by the harness',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const sent = manager.send({
        ...input,
        commandId: 'rejected',
        prompt: 'reject opening',
        queue: false
      })
      void sent.catch(() => undefined)
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      await expect(
        manager.send({
          ...input,
          commandId: 'waiting',
          prompt: 'queue report waiting',
          queue: true
        })
      ).resolves.toBe('queued')
      const stopped = manager.stop({ ...input, commandId: 'stop-rejected' })
      await writeFile(join(base, 'finish-opening'), '')
      await expect(stopped).resolves.toBe('idle')
      expect(existsSync(join(base, 'interrupt-writes'))).toBe(false)
      // An idle Stop leaves nothing held: the queued message goes on.
      expect(await manager.getSession(input)).toMatchObject({ queueHold: null })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(input, entry => {
          entries.push(entry)
        })
        expect(
          entries.some(
            entry =>
              entry.type === 'message.user' && entry.messageId === 'waiting'
          )
        ).toBe(true)
      })
    } finally {
      await writeFile(join(base, 'finish-opening'), '')
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null).each(['opened', 'stopped', null] as const)(
  'reports queueHold %s after reopen through the endpoint',
  async queueHold => {
    const { base, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'working',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('opening')
      )
      if (queueHold !== null) {
        await expect(
          manager.send({
            ...session,
            commandId: 'waiting',
            prompt: 'queue report waiting',
            queue: true
          })
        ).resolves.toBe('queued')
      }
      if (queueHold === 'stopped') {
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
        expect(await manager.getSession(session)).toMatchObject({ queueHold })
      } else {
        expect(await manager.getSession(session)).toMatchObject({
          queueHold: null
        })
      }

      await manager.detach()
      manager = await createSessionManager(options)
      const endpoint = await serveSessionManager(manager)
      try {
        const client = await connectSessionManager({
          dataDirectory: options.dataDirectory
        })
        expect(await client.getSession(session)).toMatchObject({ queueHold })
        expect(await client.listSessions()).toContainEqual(
          expect.objectContaining({ ...session, queueHold })
        )
        if (queueHold !== null) {
          await expect(
            client.releaseQueue({ ...session, commandId: 'release' })
          ).resolves.toBe('released')
          expect(await client.getSession(session)).toMatchObject({
            queueHold: null
          })
        }
      } finally {
        await endpoint.close()
      }
    } finally {
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'queueHold reports a deferred act-now send on reopen',
  async () => {
    const { base, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'queue report initial',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).lastTurn).toMatchObject({
          turnId: 'opening'
        })
      )

      const detaching = manager.detach()
      await Promise.all([
        detaching,
        expect(
          manager.send({
            ...session,
            commandId: 'deferred',
            prompt: 'queue report deferred',
            queue: false
          })
        ).resolves.toBe('queued')
      ])
      manager = await createSessionManager(options)
      expect(await manager.getSession(session)).toMatchObject({
        queueHold: 'opened'
      })
      const writes = () => readFile(join(base, 'prompt-writes'), 'utf8')
      expect(await writes()).toBe('opening\n')
      await expect(
        manager.releaseQueue({ ...session, commandId: 'release' })
      ).resolves.toBe('released')
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).lastTurn).toMatchObject({
          turnId: 'deferred'
        })
      )
      expect(await writes()).toBe('opening\ndeferred\n')
      expect(await manager.getSession(session)).toMatchObject({
        queueHold: null
      })
    } finally {
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'Stop interrupts a silent steer without resending it as a prompt',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const input = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'work',
        commandId: 'old-turn'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(input)).activeTurnId).toBe('old-turn')
      )
      const message = {
        ...input,
        prompt: 'silent steer',
        commandId: 'silent',
        queue: false
      }
      const sending = manager.send(message).catch(error => error)
      await vi.waitFor(() => stat(join(base, 'steer-entered')))
      await expect(
        manager.stop({ ...input, commandId: 'stop-silent' })
      ).resolves.toBe('stopped')
      expect(await sending).toMatchObject({
        kind: 'cancelled',
        delivery: 'unknown',
        message: 'Stop ended the wait before the provider confirmed the steer.'
      })
      await expect(manager.send(message)).rejects.toMatchObject({
        kind: 'cancelled',
        delivery: 'unknown',
        message: 'Stop ended the wait before the provider confirmed the steer.'
      })
      const entries: PublicEntry[] = []
      await manager.read(input, entry => {
        entries.push(entry)
      })
      expect(
        entries.filter(entry => entry.type === 'turn.started')
      ).toHaveLength(1)
    } finally {
      await manager.close()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'a failed restart reports the harness error and keeps waiting messages in order',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    const launch = bundle.agent.launchSpec
    let refuse = false
    bundle.agent.launchSpec = input => {
      if (refuse) throw new Error('Fixture cannot launch while signed out.')
      return launch(input)
    }
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await manager.stopEverything()
      refuse = true
      const entries = async () => {
        const log: PublicEntry[] = []
        await manager.read(session, entry => {
          log.push(entry)
        })
        return log
      }
      for (const messageId of ['first', 'second']) {
        await expect(
          manager.send({
            ...session,
            commandId: messageId,
            prompt: `queue report ${messageId}`,
            queue: true
          })
        ).resolves.toBe('queued')
      }
      await vi.waitFor(async () => {
        expect(await entries()).toContainEqual(
          expect.objectContaining({
            type: 'notice',
            message: 'Fixture cannot launch while signed out.'
          })
        )
      })
      await expect(
        manager.releaseQueue({
          ...session,
          commandId: 'try-release'
        })
      ).rejects.toThrow('Fixture cannot launch while signed out.')
      expect(
        (await entries()).filter(entry => entry.type === 'message.user')
      ).toEqual([])
      refuse = false
      await expect(
        manager.releaseQueue({
          ...session,
          commandId: 'try-release'
        })
      ).resolves.toBe('released')
      await vi.waitFor(async () => {
        expect(
          (await entries()).flatMap(entry =>
            entry.type === 'message.user' ? [entry.messageId] : []
          )
        ).toEqual(['first', 'second'])
      })
    } finally {
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null).each([
  { scenario: 'queued agent', route: 'queued', steer: false },
  { scenario: 'second act-now', route: 'steered', steer: true },
  { scenario: 'stop', route: 'cancelled', steer: false },
  { scenario: 'refused first prompt', route: 'queued', steer: false },
  { scenario: 'agent exits', route: 'queued', steer: false }
] as const)(
  'routes a second message during the prompt-start gap ($scenario)',
  async ({ scenario, route, steer }) => {
    const { base, options, bundle } = await fixture()
    const manager = await createPublicManager({
      dataDirectory: options.dataDirectory,
      keeperBinary: options.keeperBinary,
      providers: options.providers,
      hostTools: {
        name: 'app',
        helpers: 'allow',
        tools: [
          { name: 'fixture', description: 'fixture', input: z.object({}) }
        ],
        async call() {
          return { text: 'tool finished during the gap' }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        hostTools: ['fixture']
      })
      await manager.send({
        queue: false,
        ...session,
        commandId: 'opening',
        prompt:
          scenario === 'refused first prompt'
            ? 'reject opening'
            : scenario === 'second act-now'
              ? 'gated opening with requests'
              : 'gated opening'
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      const child = (await manager.getSession(session)).process
      const read = async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        return entries
      }
      const second = manager
        .send({
          ...session,
          commandId: 'second',
          prompt: 'queue report follow-up',
          queue: scenario === 'queued agent'
        })
        .catch((error: unknown) => {
          if (
            error instanceof Error &&
            'kind' in error &&
            error.kind === 'cancelled'
          )
            return 'cancelled'
          throw error
        })
      if (scenario === 'queued agent')
        await expect(second).resolves.toBe('queued')
      if (scenario === 'queued agent') {
        // Give the background queue worker a chance to act while the start gate stays closed.
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\n'
        )
      } else {
        await expect(
          Promise.race([
            second,
            new Promise(resolve => setTimeout(resolve, 50, 'waiting'))
          ])
        ).resolves.toBe('waiting')
      }
      const stopped =
        scenario === 'stop'
          ? manager.stop({ ...session, commandId: 'stop-opening' })
          : undefined
      if (stopped !== undefined) await expect(second).resolves.toBe('cancelled')
      if (scenario === 'second act-now') {
        await writeFile(join(base, 'open-gap-requests'), '')
        await vi.waitFor(async () =>
          expect((await manager.getSession(session)).openApprovalIds).toContain(
            'background-form'
          )
        )
        await writeFile(join(base, 'allow-form-response'), '')
        await expect(
          manager.answerApproval({
            ...session,
            approvalId: 'background-form',
            commandId: 'answer-gap',
            response: { allowed: true }
          })
        ).resolves.toEqual({ outcome: 'responded' })
        await vi.waitFor(async () =>
          expect(await readFile(join(base, 'tool-replies'), 'utf8')).toContain(
            'tool finished during the gap'
          )
        )
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      }
      if (scenario === 'agent exits') {
        if (!child) throw new Error('Expected a running fixture agent')
        process.kill(child.pid, 'SIGKILL')
      } else {
        // A queued message waits for the opening turn to end.
        if (scenario === 'queued agent')
          await writeFile(join(base, 'end-after-opening'), '')
        await writeFile(join(base, 'finish-opening'), '')
      }
      await expect(second).resolves.toBe(route)
      if (stopped !== undefined) {
        await expect(stopped).resolves.toBe('stopped')
        await vi.waitFor(async () =>
          expect(
            await readFile(join(base, 'opening-interrupted'), 'utf8')
          ).toBe('opening')
        )
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\n'
        )
        expect(
          (await read()).filter(
            entry =>
              entry.type === 'message.user' && entry.messageId === 'second'
          )
        ).toEqual([])
      } else {
        await vi.waitFor(async () => {
          const entries = await read()
          expect(
            entries.filter(
              entry =>
                entry.type === 'message.user' && entry.messageId === 'second'
            )
          ).toEqual([expect.objectContaining({ steer })])
          if (scenario === 'queued agent')
            expect(
              entries.filter(
                entry =>
                  entry.type === 'message.resolved' &&
                  entry.messageId === 'second'
              )
            ).toEqual([expect.objectContaining({ outcome: 'delivered' })])
        })
      }
      const expected =
        steer || stopped !== undefined ? 'opening\n' : 'opening\nsecond\n'
      const expectPromptWrites = async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          expected
        )
      await vi.waitFor(expectPromptWrites)
      await manager.close()
      await expectPromptWrites()
    } finally {
      await writeFile(join(base, 'finish-opening'), '')
      await manager.close()
    }
  },
  60_000
)

test
  .skipIf(keeperBinary === null)
  .each([
    'send',
    'start',
    'queue release',
    'act-now releases queue',
    'mid-session loss',
    'pending resume fails a started turn'
  ] as const)(
  'keeps a missing conversation bound (%s)',
  async scenario => {
    const { base, options, bundle } = await fixture()
    const launches: string[] = []
    const launch = bundle.agent.launchSpec
    bundle.agent.launchSpec = input => {
      launches.push(
        input.mode === 'resume'
          ? `resume:${input.resume.vendorSessionId}`
          : input.mode
      )
      return launch(input)
    }
    const report = vi.fn()
    const open = () =>
      createPublicManager({
        dataDirectory: options.dataDirectory,
        keeperBinary: options.keeperBinary,
        providers: options.providers,
        report
      })
    let manager = await open()
    const session = { sessionId: 'resume-test' }
    const input = {
      ...session,
      provider: bundle.id,
      model: 'fake-model',
      folder: base
    }
    const read = async () => {
      const entries: PublicEntry[] = []
      await manager.read(session, entry => {
        entries.push(entry)
      })
      return entries
    }
    const idle = () =>
      vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
    const lostTurn =
      scenario === 'mid-session loss' ||
      scenario === 'pending resume fails a started turn'
    try {
      await manager.startSession({
        ...input,
        commandId: 'first',
        prompt: 'remember papaya'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).vendorSessionId).toEqual(
          expect.any(String)
        )
      )
      await idle()
      const original = (await manager.getSession(session)).vendorSessionId
      expect(original).toEqual(expect.any(String))
      if (scenario !== 'mid-session loss') {
        await manager.close()
        manager = await open()
      }
      if (scenario === 'pending resume fails a started turn')
        await writeFile(join(base, 'resume-pending'), '')
      if (lostTurn) {
        await manager.send({
          queue: false,
          ...session,
          commandId: 'lost-turn',
          prompt: 'loses conversation'
        })
        await vi.waitFor(async () =>
          expect(
            (await read()).filter(
              entry =>
                entry.type === 'turn.completed' && entry.turnId === 'lost-turn'
            )
          ).toEqual([
            expect.objectContaining({
              outcome: 'failed',
              error: missingMessage
            })
          ])
        )
      }
      await writeFile(join(base, 'resume-missing'), '')
      const queued =
        scenario === 'queue release' || scenario === 'act-now releases queue'
      if (queued) {
        await expect(
          manager.send({
            ...session,
            commandId: 'queued',
            prompt: 'queue report agent',
            queue: true
          })
        ).resolves.toBe('queued')
        await vi.waitFor(async () =>
          expect(
            (await read()).filter(
              entry =>
                entry.type === 'notice' && entry.message === missingMessage
            )
          ).toHaveLength(1)
        )
        expect(
          (await read()).filter(
            entry =>
              entry.type === 'message.resolved' && entry.messageId === 'queued'
          )
        ).toEqual([])
      } else {
        const refused =
          scenario === 'start'
            ? manager.startSession({
                ...input,
                commandId: 'absent',
                prompt: 'absent text'
              })
            : manager.send({
                queue: false,
                ...session,
                commandId: 'absent',
                prompt: 'absent text'
              })
        if (scenario === 'send') {
          await expect(refused).resolves.toBe('queued')
          await vi.waitFor(async () =>
            expect(await read()).toContainEqual(
              expect.objectContaining({
                type: 'message.resolved',
                messageId: 'absent',
                outcome: 'failed',
                reason: missingMessage
              })
            )
          )
        } else {
          await expect(refused).rejects.toMatchObject({
            kind: 'conversation-missing',
            sessionId: session.sessionId,
            provider: bundle.id,
            message: missingMessage,
            cause: { code: 'fixture-conversation-gone' }
          })
        }
      }
      expect((await manager.getSession(session)).vendorSessionId).toBe(original)
      expect(
        (await read()).filter(
          entry =>
            entry.type === 'session.rebound' ||
            (entry.type === 'message.user' &&
              entry.messageId !== 'first' &&
              entry.messageId !== 'lost-turn')
        )
      ).toEqual([])
      expect(launches).toEqual([
        'new',
        ...Array(
          scenario === 'pending resume fails a started turn' ? 2 : 1
        ).fill(`resume:${original}`)
      ])
      await rm(join(base, 'resume-missing'), { force: true })
      await rm(join(base, 'resume-pending'), { force: true })
      if (scenario === 'queue release')
        await expect(
          manager.releaseQueue({ ...session, commandId: 'release' })
        ).resolves.toBe('released')
      else
        await manager.send({
          queue: false,
          ...session,
          commandId: 'later',
          prompt: 'queue report later'
        })
      await vi.waitFor(async () => {
        const entries = await read()
        if (queued)
          expect(
            entries.filter(
              entry =>
                entry.type === 'message.resolved' &&
                entry.messageId === 'queued'
            )
          ).toEqual([expect.objectContaining({ outcome: 'delivered' })])
        const messages = entries
          .filter(entry => entry.type === 'message.user')
          .map(entry => entry.messageId)
        expect(messages).toEqual([
          'first',
          ...(lostTurn ? ['lost-turn'] : []),
          ...(scenario === 'queue release' ? [] : ['later']),
          ...(queued ? ['queued'] : [])
        ])
        expect(
          entries.filter(
            entry => entry.type === 'notice' && entry.message === missingMessage
          )
        ).toHaveLength(queued ? 1 : 0)
      })
      expect((await manager.getSession(session)).vendorSessionId).toBe(original)
      expect(launches.slice(1)).toEqual(
        Array(launches.length - 1).fill(`resume:${original}`)
      )
      const expectedPrompts = [
        'first',
        ...(lostTurn ? ['lost-turn'] : []),
        ...(scenario === 'queue release' ? [] : ['later']),
        ...(queued ? ['queued'] : [])
      ]
      const expectPromptWrites = async () =>
        expect(
          (await readFile(join(base, 'prompt-writes'), 'utf8'))
            .trim()
            .split('\n')
        ).toEqual(expectedPrompts)
      await vi.waitFor(expectPromptWrites)
      await manager.close()
      await expectPromptWrites()
    } finally {
      await manager.close()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'refuses to implicitly replace an existing session that has no saved conversation',
  async () => {
    const { base, options, bundle } = await fixture()
    const launches = vi.spyOn(bundle.agent, 'launchSpec')
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      hostTools: 'changeable'
    })
    const manager = await createPublicManager({
      ...options,
      providers: [withTestServices(bundle, service)],
      hostTools: appTools
    })
    try {
      const input = {
        sessionId: 'no-conversation',
        provider: bundle.id,
        model: 'fake-model',
        folder: base
      }
      await manager.startSession({
        ...input,
        commandId: 'lost-turn',
        prompt: 'loses conversation'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(input)).turns.at(-1)?.outcome
        ).toBe('failed')
      )
      await manager.stopEverything()
      const message = 'This session has no saved conversation to continue.'
      await expect(
        manager.startSession({
          ...input,
          prompt: '',
          vendorTools: { helpers: 'off' }
        })
      ).rejects.toMatchObject({
        kind: 'conversation-missing',
        message,
        raw: undefined
      })
      await expect(
        manager.setHostTools({ ...input, hostTools: ['one'] })
      ).rejects.toMatchObject({
        kind: 'conversation-missing',
        message,
        raw: undefined
      })
      await expect(
        manager.send({
          queue: false,
          ...input,
          commandId: 'second',
          prompt: 'later'
        })
      ).resolves.toBe('queued')
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(input, entry => {
          entries.push(entry)
        })
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: 'message.resolved',
            messageId: 'second',
            outcome: 'failed',
            reason: message
          })
        )
      })
      expect(launches).toHaveBeenCalledTimes(1)
      expect(await manager.getSession(input)).toMatchObject({
        vendorSessionId: null,
        hostTools: []
      })
      expect(
        (await manager.readConversation(input)).turns.map(turn => turn.outcome)
      ).toEqual(['failed'])
    } finally {
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a retried send keeps its receipt after summarize and detach',
  async () => {
    const { base, options, bundle } = await fixture()
    const managerOptions = {
      ...options,
      providers: [
        withTestServices(
          bundle,
          serviceFor(bundle.id, {
            ...noCapabilities,
            handoff: { deliver: true, inlineContext: true }
          })
        )
      ]
    }
    let manager = await createPublicManager(managerOptions)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'remember papaya',
        commandId: 'original'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed'])
      )
      await manager.send({
        queue: false,
        ...session,
        prompt: 'queue report second',
        commandId: 'second'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed', 'completed'])
      )
      await manager.summarize({
        ...session,

        above: { turnId: TurnId.nth(2) },
        summary: 'Remember papaya.'
      })
      await manager.detach()
      manager = await createPublicManager(managerOptions)
      await expect(
        manager.send({
          queue: false,
          ...session,
          prompt: 'remember papaya',
          commandId: 'original'
        })
      ).rejects.toMatchObject({ delivery: 'unknown' })
      await new Promise(resolve => setTimeout(resolve, 100))
      const writes = (await readFile(join(base, 'prompt-writes'), 'utf8'))
        .trim()
        .split('\n')
      expect(writes.filter(id => id === 'original')).toHaveLength(1)
    } finally {
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'reattached Stop retry never interrupts a later turn',
  async () => {
    const { base, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    const session = await manager.startSession({
      provider: bundle.id,
      model: 'fake-model',
      folder: base,
      commandId: 'first',
      prompt: 'initial work'
    })
    try {
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('first')
      )
      const stopping = manager.stop({
        ...session,
        commandId: 'stop-before-detach'
      })
      void stopping.catch(() => undefined)
      await vi.waitFor(() => stat(join(base, 'interrupt-writes')))
      await manager.detach()
      await expect(stopping).rejects.toMatchObject({
        kind: 'hyper-unavailable'
      })
      await writeFile(join(base, 'finish-stop'), '')
      manager = await createSessionManager(options)
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      await manager.send({
        queue: false,
        ...session,
        commandId: 'later',
        prompt: 'working'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('later')
      )
      await expect(
        manager.stop({ ...session, commandId: 'stop-before-detach' })
      ).resolves.toBe('stopped')
      expect((await manager.getSession(session)).activeTurnId).toBe('later')
      expect(
        (await readFile(join(base, 'interrupt-writes'), 'utf8'))
          .trim()
          .split('\n')
      ).toEqual(['first'])
    } finally {
      await writeFile(join(base, 'finish-stop'), '')
      await manager.close().catch(() => undefined)
    }
  },
  15000
)

test
  .skipIf(keeperBinary === null)
  .each([
    'same',
    'different',
    'unknown',
    'missing',
    'queued',
    'twice'
  ] as const)(
  'an interrupted send receipt after replacement: %s',
  async scenario => {
    const { base, options, bundle } = await fixture()
    const originalCreate = keeperHost.createKeeperHost
    let failResult = true
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        const host = originalCreate(input)
        return {
          ...host,
          appendHistory(action) {
            if (
              failResult &&
              action.entries.some(
                value =>
                  value !== null &&
                  typeof value === 'object' &&
                  Reflect.get(value, 'type') === 'command' &&
                  Reflect.get(value, 'command') === 'send' &&
                  Reflect.get(value, 'state') === 'settled' &&
                  Reflect.get(value, 'commandId') === 'original'
              )
            ) {
              failResult = false
              throw new Error('fixture: interrupted after the vendor receipt')
            }
            return host.appendHistory(action)
          }
        }
      })
    const managerOptions = {
      ...options,
      providers: [
        withTestServices(
          bundle,
          serviceFor(bundle.id, {
            ...noCapabilities,
            handoff: { deliver: true, inlineContext: true }
          })
        )
      ]
    }
    let manager = await createPublicManager(managerOptions)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await expect(
        manager.send({
          queue: false,
          ...session,
          prompt: 'remember papaya',
          commandId: 'original'
        })
      ).rejects.toThrow('fixture: interrupted after the vendor receipt')
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed'])
      )
      await manager.send({
        queue: false,
        ...session,
        prompt: 'queue report second',
        commandId: 'second'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed', 'completed'])
      )
      if (
        scenario === 'unknown' ||
        scenario === 'missing' ||
        scenario === 'queued'
      ) {
        await manager.close()
        const db = new DatabaseSync(
          join(base, 'data', 'sessions', session.sessionId, 'session.sqlite')
        )
        try {
          const row = db
            .prepare('SELECT value FROM commands WHERE key = ?')
            .get('original')
          if (row === undefined) throw new Error('Original receipt missing')
          const value = decodeSavedValue(row['value'] as Uint8Array) as Record<
            string,
            unknown
          >
          const { result: _result, ...withoutResult } = value
          const changed =
            scenario === 'missing'
              ? withoutResult
              : {
                  ...value,
                  result: {
                    delivery: scenario === 'queued' ? 'queued' : 'unknown'
                  }
                }
          db.prepare('UPDATE commands SET value = ? WHERE key = ?').run(
            encodeSavedValue(changed),
            'original'
          )
        } finally {
          db.close()
        }
        manager = await createPublicManager(managerOptions)
      }
      await manager.summarize({
        ...session,

        above: { turnId: TurnId.nth(2) },
        summary: 'Remember papaya.'
      })
      if (scenario === 'twice') {
        await manager.send({
          queue: false,
          ...session,
          prompt: 'queue report third',
          commandId: 'third'
        })
        await vi.waitFor(async () => {
          const entries: PublicEntry[] = []
          await manager.read(session, entry => {
            entries.push(entry)
          })
          expect(
            entries.some(
              entry =>
                entry.type === 'turn.completed' && entry.turnId === 'third'
            )
          ).toBe(true)
        })
        await manager.summarize({
          ...session,

          above: { turnId: TurnId.nth(2) },
          summary: 'Still remember papaya.'
        })
      }
      await manager.detach()
      manager = await createPublicManager(managerOptions)
      const retry = manager.send({
        queue: false,
        ...session,
        prompt:
          scenario === 'different' ? 'different content' : 'remember papaya',
        commandId: 'original'
      })
      if (scenario === 'different')
        await expect(retry).rejects.toMatchObject({ kind: 'invalid-request' })
      else if (
        scenario === 'unknown' ||
        scenario === 'missing' ||
        scenario === 'queued'
      )
        await expect(retry).rejects.toThrow(/unknown/i)
      else await expect(retry).rejects.toMatchObject({ delivery: 'unknown' })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(
        (await readFile(join(base, 'prompt-writes'), 'utf8'))
          .trim()
          .split('\n')
          .filter(id => id === 'original')
      ).toHaveLength(1)
    } finally {
      spy.mockRestore()
      await manager.close().catch(() => undefined)
    }
  },
  30000
)

test
  .skipIf(keeperBinary === null)
  .each(['found', 'unknown', 'no-intent'] as const)(
  'a missing replaced store does not create a database and preserves receipt uncertainty: %s',
  async scenario => {
    const { base, options, bundle } = await fixture()
    const reports: string[] = []
    const originalCreate = keeperHost.createKeeperHost
    let captured: ReturnType<typeof keeperHost.createKeeperHost> | undefined
    let failResult = true
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(input => {
        const host = originalCreate(input)
        captured = host
        return {
          ...host,
          appendHistory(action) {
            if (
              failResult &&
              action.entries.some(
                value =>
                  value !== null &&
                  typeof value === 'object' &&
                  Reflect.get(value, 'type') === 'command' &&
                  Reflect.get(value, 'command') === 'send' &&
                  Reflect.get(value, 'state') === 'settled' &&
                  Reflect.get(value, 'commandId') === 'original'
              )
            ) {
              failResult = false
              throw new Error('fixture: receipt recorded')
            }
            return host.appendHistory(action)
          }
        }
      })
    const managerOptions = {
      ...options,
      report: ({ message }: import('../public.js').Diagnostic) =>
        reports.push(message),
      providers: [
        withTestServices(
          bundle,
          serviceFor(bundle.id, {
            ...noCapabilities,
            handoff: { deliver: true, inlineContext: true },
            fork: { latest: true, throughTurn: true, ephemeral: false }
          })
        )
      ]
    }
    let manager = await createPublicManager(managerOptions)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      await expect(
        manager.send({
          queue: false,
          ...session,
          prompt: 'remember papaya',
          commandId: 'original'
        })
      ).rejects.toThrow('fixture: receipt recorded')
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed'])
      )
      await manager.send({
        queue: false,
        ...session,
        prompt: 'queue report second',
        commandId: 'second'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.map(
            turn => turn.outcome
          )
        ).toEqual(['completed', 'completed'])
      )
      await manager.summarize({
        ...session,

        above: { turnId: TurnId.nth(2) },
        summary: 'Remember papaya.'
      })
      await manager.send({
        queue: false,
        ...session,
        prompt: 'queue report third',
        commandId: 'third'
      })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(
          entries.some(
            entry => entry.type === 'turn.completed' && entry.turnId === 'third'
          )
        ).toBe(true)
      })
      await manager.summarize({
        ...session,

        above: { turnId: TurnId.nth(2) },
        summary: 'Still remember papaya.'
      })
      await manager.detach()
      const root = join(base, 'data', 'sessions', session.sessionId)
      const index = DurableSessionStore.open(root)
      const plans = index
        .replacements()
        .filter(plan => plan.step === 'committed')
      index.close()
      expect(plans.length).toBeGreaterThanOrEqual(2)
      const missing = join(
        root,
        'incarnations',
        plans[0]!.result.to,
        'session.sqlite'
      )
      await rm(missing)
      if (scenario !== 'found') {
        const db = new DatabaseSync(join(root, 'session.sqlite'))
        db.prepare('DELETE FROM commands WHERE key = ?').run('original')
        if (scenario === 'no-intent')
          db.prepare(
            "DELETE FROM history_lookup WHERE kind = 'command' AND id = ?"
          ).run('original')
        db.close()
      }
      manager = await createPublicManager(managerOptions)
      const retry = manager.send({
        queue: false,
        ...session,
        prompt: 'remember papaya',
        commandId: 'original'
      })
      if (scenario === 'no-intent') {
        await expect(retry).resolves.toBe('queued')
        await vi.waitFor(async () =>
          expect(
            (await readFile(join(base, 'prompt-writes'), 'utf8'))
              .trim()
              .split('\n')
              .filter(id => id === 'original')
          ).toHaveLength(2)
        )
      } else await expect(retry).rejects.toMatchObject({ delivery: 'unknown' })
      if (captured === undefined) throw new Error('Host not captured')
      const id = session.sessionId as Parameters<
        typeof captured.forkConversation
      >[0]['sessionId']
      const current = captured.readHistory({ sessionId: id, raw: false })
      await expect(
        captured.forkConversation({
          sessionId: id,
          operationId: 'missing-fork',
          expected: {
            incarnation: current.definition.incarnation,
            historyRevision: current.historyRevision
          },
          point: { kind: 'latest' }
        })
      ).resolves.toEqual({ resume: { vendorSessionId: 'fixture-fork' } })
      expect(
        (await readFile(join(base, 'fork-writes'), 'utf8')).trim().split('\n')
      ).toEqual(['fork/missing-fork'])
      await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(
        reports.filter(
          message =>
            message.includes('missing') && message.includes(plans[0]!.result.to)
        )
      ).toHaveLength(1)
      const writes = (await readFile(join(base, 'prompt-writes'), 'utf8'))
        .trim()
        .split('\n')
      expect(writes.filter(id => id === 'original')).toHaveLength(
        scenario === 'no-intent' ? 2 : 1
      )
      await manager.send({
        queue: false,
        ...session,
        commandId: 'fresh',
        prompt: 'queue report fresh'
      })
      await vi.waitFor(async () =>
        expect(
          (await readFile(join(base, 'prompt-writes'), 'utf8')).split('\n')
        ).toContain('fresh')
      )
    } finally {
      spy.mockRestore()
      await manager.close().catch(() => undefined)
    }
  },
  30000
)

test.skipIf(keeperBinary === null).each([
  ['before-read', false],
  ['after-read', false],
  ['before-read', true],
  ['after-read', true]
] as const)(
  'subscribe catches an entry committed %s the scan and before registration (existing subscriber: %s)',
  async (when, existing) => {
    const { base, options, bundle } = await fixture()
    const openHost = keeperHost.createKeeperHost
    let armed = false,
      injected = false
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(options => {
        const host = openHost(options)
        return {
          ...host,
          *historyPages(view, input) {
            const inject = () => {
              if (!armed || injected) return
              injected = true
              host.appendHistory({
                sessionId: view.sessionId,
                operationId: 'between-scan',
                entries: [
                  {
                    formatVersion: 1,
                    id: 'between-scan',
                    sessionId: view.sessionId,
                    at: 1,
                    type: 'notice',
                    message: 'between scan and registration'
                  }
                ]
              })
            }
            if (when === 'before-read') inject()
            yield* host.historyPages(view, input)
            if (when === 'after-read') inject()
          }
        }
      })
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'hello'
      })
      const old: PublicEntry[] = []
      await manager.read({ ...session, raw: true }, entry => {
        old.push(entry)
      })
      const anchor = (await manager.getSession(session)).lastEntryId
      expect(anchor).not.toBeNull()
      if (anchor === undefined || anchor === null)
        throw new Error('Missing read anchor')
      const anchorIndex = old.findLastIndex(entry => entry.id === anchor)
      expect(anchorIndex).toBeGreaterThanOrEqual(0)
      const beforeAnchor = new Set(
        old.slice(0, anchorIndex + 1).map(entry => entry.id)
      )
      const received: PublicEntry[] = []
      const prior = existing
        ? await manager.subscribe(
            { ...session, after: anchor, raw: true },
            () => {}
          )
        : undefined
      armed = true
      const stop = await manager.subscribe(
        { ...session, after: anchor, raw: true },
        entry => {
          received.push(entry)
        }
      )
      try {
        expect(injected).toBe(true)
        await vi.waitFor(() =>
          expect(
            received.filter(entry => entry.id === 'between-scan')
          ).toHaveLength(1)
        )
        expect(
          received.filter(entry => entry.id === 'between-scan')
        ).toHaveLength(1)
        expect(received.filter(entry => beforeAnchor.has(entry.id))).toEqual([])
      } finally {
        stop()
        prior?.()
      }
    } finally {
      await manager.close().catch(() => undefined)
      spy.mockRestore()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null).each([false, true])(
  'subscribe from the start replays a long log in pages and catches what is saved between pages, once each and in order (existing subscriber: %s)',
  async existing => {
    const { base, options, bundle } = await fixture()
    const openHost = keeperHost.createKeeperHost
    let host: ReturnType<typeof openHost> | undefined
    let armed = false
    let pagesRead = 0
    const notice = (sessionId: string, id: string) => ({
      formatVersion: 1,
      id,
      sessionId,
      at: 1,
      type: 'notice',
      message: id
    })
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(options => {
        const opened = openHost(options)
        host = opened
        return {
          ...opened,
          *historyPages(view, input) {
            for (const page of opened.historyPages(view, input)) {
              yield page
              if (!armed) continue
              pagesRead++
              opened.appendHistory({
                sessionId: view.sessionId,
                operationId: `between-${pagesRead}`,
                entries: [notice(view.sessionId, `between-${pagesRead}`)]
              })
            }
          }
        }
      })
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'hello'
      })
      for (let index = 0; index < 600; index++)
        host?.appendHistory({
          sessionId: session.sessionId as never,
          operationId: `seed-${index}`,
          entries: [notice(session.sessionId, `seed-${index}`)]
        })
      const other: string[] = []
      const prior = existing
        ? await manager.subscribe({ ...session, after: null, raw: true }, e => {
            other.push(e.id)
          })
        : undefined
      armed = true
      const received: string[] = []
      const stop = await manager.subscribe(
        { ...session, after: null, raw: true },
        entry => {
          received.push(entry.id)
        }
      )
      armed = false
      try {
        expect(pagesRead).toBeGreaterThanOrEqual(3)
        const all: string[] = []
        await vi.waitFor(async () => {
          all.length = 0
          await manager.read({ ...session, raw: true }, entry => {
            all.push(entry.id)
          })
          expect(received).toEqual(all)
        })
        expect(all).toContain(`between-${pagesRead}`)
        expect(new Set(received).size).toBe(received.length)
        if (existing) await vi.waitFor(() => expect(other).toEqual(all))
      } finally {
        stop()
        prior?.()
      }
    } finally {
      await manager.close().catch(() => undefined)
      spy.mockRestore()
    }
  },
  600_000
)

const seededManager = async (rows: number) => {
  const { base, options, bundle } = await fixture()
  const openHost = keeperHost.createKeeperHost
  const captured: {
    host?: ReturnType<typeof openHost>
    onPage?: (() => void) | undefined
  } = {}
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const opened = openHost(options)
      captured.host = opened
      return {
        ...opened,
        *historyPages(view, input) {
          for (const page of opened.historyPages(view, input)) {
            yield page
            captured.onPage?.()
          }
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  const manager = await createSessionManager(options)
  onTestFinished(() => manager.close().catch(() => undefined))
  const session = await manager.startSession({
    provider: bundle.id,
    model: 'fake-model',
    folder: base,
    prompt: 'queue report seed'
  })
  await vi.waitFor(async () => {
    const view = await manager.getSession(session)
    expect(view.lastTurn).not.toBeNull()
    expect(view.state).toBe('idle')
  })
  for (let index = 0; index < rows; index++)
    captured.host?.appendHistory({
      sessionId: session.sessionId as never,
      operationId: `seed-${index}`,
      entries: [
        {
          formatVersion: 1,
          id: `seed-${index}`,
          sessionId: session.sessionId,
          at: 1,
          type: 'notice',
          message: `seed-${index}`
        }
      ]
    })
  const everything = async () => {
    const all: string[] = []
    await manager.read({ ...session, raw: true }, entry => {
      all.push(entry.id)
    })
    return all
  }
  return { manager, session, captured, everything }
}

test.skipIf(keeperBinary === null)(
  'two subscriptions starting at once both join and both get what comes live',
  async () => {
    const { manager, session, everything } = await seededManager(600)
    const first: string[] = []
    const second: string[] = []
    const stops = await Promise.all([
      manager.subscribe({ ...session, after: null, raw: true }, entry => {
        first.push(entry.id)
      }),
      manager.subscribe({ ...session, after: null, raw: true }, entry => {
        second.push(entry.id)
      })
    ])
    try {
      await manager.send({ ...session, prompt: 'live now', queue: false })
      await vi.waitFor(async () => {
        const all = await everything()
        expect(all.length).toBeGreaterThan(601)
        expect(first).toEqual(all)
        expect(second).toEqual(all)
      })
    } finally {
      for (const stop of stops) stop()
    }
  },
  600_000
)

test.skipIf(keeperBinary === null)(
  'a stalled listener holds a long replay once, not once per page, and gets everything in order when it moves again',
  async () => {
    const { manager, session, everything } = await seededManager(2_000)
    const gate = Promise.withResolvers<void>()
    const received: string[] = []
    const started = performance.now()
    const stop = await manager.subscribe(
      { ...session, after: null, raw: true },
      async entry => {
        received.push(entry.id)
        if (received.length === 1) await gate.promise
      }
    )
    try {
      // About one second of waiting in all; once per page would be tens of seconds.
      expect(performance.now() - started).toBeLessThan(8_000)
      expect(received).toHaveLength(1)
      gate.resolve()
      const all = await everything()
      await vi.waitFor(() => expect(received).toEqual(all), { timeout: 20_000 })
    } finally {
      gate.resolve()
      stop()
    }
  },
  600_000
)

test.skipIf(keeperBinary === null)(
  'closing the manager ends a subscription still replaying, and it never joins',
  async () => {
    const { manager, session } = await seededManager(2_000)
    const gate = Promise.withResolvers<void>()
    const received: string[] = []
    const opening = manager.subscribe(
      { ...session, after: null, raw: true },
      async entry => {
        received.push(entry.id)
        if (received.length === 1) await gate.promise
      }
    )
    await vi.waitFor(() => expect(received).toHaveLength(1))
    await manager.close()
    gate.resolve()
    const stop = await opening
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(received).toHaveLength(1)
    stop()
  },
  600_000
)

test.skipIf(keeperBinary === null)(
  'detaching while a subscription replays ends it, and its listener gets nothing more',
  async () => {
    const { manager, session } = await seededManager(2_000)
    const gate = Promise.withResolvers<void>()
    const received: string[] = []
    const opening = manager.subscribe(
      { ...session, after: null, raw: true },
      async entry => {
        received.push(entry.id)
        if (received.length === 1) await gate.promise
      }
    )
    await vi.waitFor(() => expect(received).toHaveLength(1))
    const detached = manager.detach()
    const stop = await opening
    gate.resolve()
    await detached
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(received).toHaveLength(1)
    stop()
  },
  600_000
)

test.skipIf(keeperBinary === null).each([false, true])(
  'an agent restart during a subscription replay still gives every entry once, in order (existing subscriber: %s)',
  async existing => {
    const { manager, session, captured, everything } = await seededManager(600)
    const other: string[] = []
    const prior = existing
      ? await manager.subscribe({ ...session, after: null, raw: true }, e => {
          other.push(e.id)
        })
      : undefined
    let restart: Promise<unknown> | undefined
    captured.onPage = () => {
      restart ??= captured.host!.restartAgent({
        sessionId: session.sessionId as never,
        force: true
      })
    }
    const received: string[] = []
    const stop = await manager.subscribe(
      { ...session, after: null, raw: true },
      entry => {
        received.push(entry.id)
      }
    )
    captured.onPage = undefined
    try {
      expect(restart).toBeDefined()
      await restart
      await manager.send({ ...session, prompt: 'after restart', queue: false })
      await vi.waitFor(async () => {
        const all = await everything()
        expect(received).toEqual(all)
        if (existing) expect(other).toEqual(all)
      })
      expect(new Set(received).size).toBe(received.length)
    } finally {
      stop()
      prior?.()
    }
  },
  240_000
)

test.skipIf(keeperBinary === null)(
  'a replacement under a live reader is caught up in pages, with the event loop running between them',
  async () => {
    const { base, options, bundle } = await fixture()
    const openHost = keeperHost.createKeeperHost
    const watched: {
      host?: ReturnType<typeof openHost>
      onPage?: (() => void) | undefined
      wholeResets: number
    } = { wholeResets: 0 }
    const spy = vi
      .spyOn(keeperHost, 'createKeeperHost')
      .mockImplementation(hostOptions => {
        const opened = openHost(hostOptions)
        watched.host = opened
        return {
          ...opened,
          readLiveHistory(id, tail, raw) {
            const read = opened.readLiveHistory(id, tail, raw)
            if (read.reset && tail !== undefined) watched.wholeResets++
            return read
          },
          *historyPages(view, input) {
            for (const page of opened.historyPages(view, input)) {
              yield page
              watched.onPage?.()
            }
          }
        }
      })
    onTestFinished(() => spy.mockRestore())
    const manager = await createSessionManager({
      ...options,
      providers: [
        withTestServices(
          bundle,
          serviceFor(bundle.id, {
            ...noCapabilities,
            handoff: { deliver: true, inlineContext: true }
          })
        )
      ]
    })
    onTestFinished(() => manager.close().catch(() => undefined))
    const session = await manager.startSession({
      provider: bundle.id,
      model: 'fake-model',
      folder: base,
      prompt: ''
    })
    for (const text of ['queue report first', 'queue report second']) {
      await manager.send({ ...session, prompt: text, queue: false })
      await vi.waitFor(async () => {
        const turns = (await manager.readConversation(session)).turns
        expect(turns.at(-1)?.outcome).toBe('completed')
        expect((await manager.getSession(session)).state).toBe('idle')
      })
    }
    for (let index = 0; index < 1_000; index += 50)
      watched.host?.appendHistory({
        sessionId: session.sessionId as never,
        operationId: `seed-${index}`,
        entries: Array.from({ length: 50 }, (_, offset) => ({
          formatVersion: 1,
          id: `seed-${index + offset}`,
          sessionId: session.sessionId,
          at: 1,
          type: 'notice',
          message: `seed-${index + offset}`
        }))
      })
    const received: string[] = []
    // Set by the reader itself when the summary's own entry arrives, in the
    // catch-up's last page: a poll of `received` could set it after the first
    // page (the replaced history opens with entries that aren't seeds) and
    // stop the count early.
    const watching = { from: Number.POSITIVE_INFINITY, compacted: false }
    const stop = await manager.subscribe(
      { ...session, after: null, raw: true },
      entry => {
        received.push(entry.id)
        if (
          received.length > watching.from &&
          entry.type === 'session.compacted'
        )
          watching.compacted = true
      }
    )
    try {
      await vi.waitFor(() => expect(received).toContain('seed-999'))
      // Each page of the catch-up is made heavier than a time slice, so the
      // catch-up must hand the loop back between pages: a setImmediate chain
      // counts those turns of the loop.
      let turns = 0
      let counting = true
      const spin = () => {
        turns++
        if (counting) setImmediate(spin)
      }
      setImmediate(spin)
      const turnsAtPage: number[] = []
      watched.onPage = () => {
        if (watching.compacted) return
        const until = performance.now() + 11
        while (performance.now() < until) {}
        turnsAtPage.push(turns)
      }
      watching.from = received.length
      await manager.summarize({
        ...session,

        above: { turnId: TurnId.nth(2) },
        summary: 'Earlier context'
      })
      await vi.waitFor(() => expect(watching.compacted).toBe(true))
      counting = false
      watched.onPage = undefined
      await vi.waitFor(async () => {
        const all: string[] = []
        await manager.read({ ...session, raw: true }, entry => {
          all.push(entry.id)
        })
        expect(received).toEqual(all)
      })
      expect(watched.wholeResets).toBe(0)
      expect(turnsAtPage.length).toBeGreaterThan(2)
      for (let page = 1; page < turnsAtPage.length; page++)
        expect(turnsAtPage[page]).toBeGreaterThan(turnsAtPage[page - 1]!)
      expect(new Set(received).size).toBe(received.length)
    } finally {
      stop()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'a backlog of more than a page under a live reader is caught up in pages, once each and in order',
  async () => {
    const { manager, session, captured, everything } = await seededManager(10)
    const received: string[] = []
    const stop = await manager.subscribe(
      { ...session, after: null, raw: true },
      entry => {
        received.push(entry.id)
      }
    )
    try {
      await vi.waitFor(() => expect(received).toContain('seed-9'))
      for (let index = 0; index < 500; index += 50)
        captured.host?.appendHistory({
          sessionId: session.sessionId as never,
          operationId: `backlog-${index}`,
          entries: Array.from({ length: 50 }, (_, offset) => ({
            formatVersion: 1,
            id: `backlog-${index + offset}`,
            sessionId: session.sessionId,
            at: 1,
            type: 'notice',
            message: `backlog-${index + offset}`
          }))
        })
      let pages = 0
      captured.onPage = () => pages++
      await manager.send({
        ...session,
        prompt: 'after the backlog',
        queue: false
      })
      await vi.waitFor(() => expect(received).toContain('backlog-499'))
      captured.onPage = undefined
      expect(pages).toBeGreaterThan(1)
      await vi.waitFor(async () => expect(received).toEqual(await everything()))
      expect(new Set(received).size).toBe(received.length)
    } finally {
      stop()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'a live catch-up that fails partway ends its listeners and delivers nothing twice',
  async () => {
    const { manager, session, captured, everything } = await seededManager(10)
    const received: string[] = []
    const drops: string[] = []
    const stop = await manager.subscribe(
      {
        ...session,
        after: null,
        raw: true,
        onDrop: drop => drops.push(drop.reason)
      },
      entry => {
        received.push(entry.id)
      }
    )
    try {
      await vi.waitFor(() => expect(received).toContain('seed-9'))
      for (let index = 0; index < 500; index += 50)
        captured.host?.appendHistory({
          sessionId: session.sessionId as never,
          operationId: `backlog-${index}`,
          entries: Array.from({ length: 50 }, (_, offset) => ({
            formatVersion: 1,
            id: `backlog-${index + offset}`,
            sessionId: session.sessionId,
            at: 1,
            type: 'notice',
            message: `backlog-${index + offset}`
          }))
        })
      // The catch-up's second page fails to read, after its first was delivered.
      let pages = 0
      captured.onPage = () => {
        if (++pages === 1) throw new Error('fixture: page unreadable')
      }
      await manager.send({
        ...session,
        prompt: 'after the backlog',
        queue: false
      })
      await vi.waitFor(() => expect(drops).toEqual(['protocol']))
      captured.onPage = undefined
      expect(received).toContain('backlog-0')
      expect(new Set(received).size).toBe(received.length)
      // Later commits reach a new subscriber, and the ended one gets nothing more.
      const count = received.length
      await manager.send({ ...session, prompt: 'later', queue: false })
      const again: string[] = []
      const next = await manager.subscribe(
        { ...session, after: null, raw: true },
        entry => {
          again.push(entry.id)
        }
      )
      await vi.waitFor(async () => expect(again).toEqual(await everything()))
      next()
      expect(received.length).toBe(count)
    } finally {
      stop()
    }
  },
  60_000
)

test.skipIf(keeperBinary === null).each(['agent', 'act-now'] as const)(
  'a written %s prompt is unknown if the agent exits before it starts',
  async sender => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'working',
        commandId: 'initial'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('initial')
      )
      // A message queued behind the running turn is held by the Stop. Any
      // send releases the hold, so one sent after the Stop starts at once.
      if (sender === 'act-now')
        await expect(
          manager.send({
            ...session,
            commandId: 'queued',
            prompt: 'queue report held',
            queue: true
          })
        ).resolves.toBe('queued')
      await manager.stop({ ...session, commandId: 'stop' })
      if (sender === 'agent')
        await expect(
          manager.send({
            ...session,
            commandId: 'queued',
            prompt: 'gated opening',
            queue: true
          })
        ).resolves.toBe('queued')
      const actNow =
        sender === 'act-now'
          ? manager
              .send({
                ...session,
                commandId: 'act-now',
                prompt: 'gated opening',
                queue: false
              })
              .then(
                value => ({ value }),
                error => ({ error })
              )
          : null
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      const child = (await manager.getSession(session)).process
      if (!child) throw new Error('fixture agent is not running')
      process.kill(child.pid, 'SIGKILL')
      if (actNow !== null) {
        const result = await actNow
        expect(result).toMatchObject({ error: { delivery: 'unknown' } })
      } else {
        await vi.waitFor(async () => {
          const rows: PublicEntry[] = []
          await manager.read(session, row => {
            rows.push(row)
          })
          expect(rows).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId: 'queued',
              outcome: 'unknown'
            })
          )
        })
      }
      const writes = (await readFile(join(base, 'prompt-writes'), 'utf8'))
        .trim()
        .split('\n')
      expect(
        writes.filter(
          id => id === (sender === 'act-now' ? 'act-now' : 'queued')
        )
      ).toHaveLength(1)
    } finally {
      await manager.close()
    }
  },
  15_000
)

test.skipIf(keeperBinary === null)(
  'a prompt that started remains delivered when the agent immediately exits',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createPublicManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'working',
        commandId: 'initial'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('initial')
      )
      await manager.stop({ ...session, commandId: 'stop' })
      await manager.send({
        ...session,
        commandId: 'queued',
        prompt: 'gated opening',
        queue: true
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      await writeFile(join(base, 'exit-after-opening'), '')
      await writeFile(join(base, 'finish-opening'), '')
      await vi.waitFor(async () => {
        const rows: PublicEntry[] = []
        await manager.read(session, row => {
          rows.push(row)
        })
        expect(rows).toContainEqual(
          expect.objectContaining({
            type: 'message.resolved',
            messageId: 'queued',
            outcome: 'delivered'
          })
        )
      })
      expect(
        (await readFile(join(base, 'prompt-writes'), 'utf8'))
          .trim()
          .split('\n')
          .filter(id => id === 'queued')
      ).toHaveLength(1)
    } finally {
      await manager.close()
    }
  },
  15_000
)

test.skipIf(keeperBinary === null)(
  'a written queued prompt settles after stopEverything and reopen',
  async () => {
    const { base, options, bundle } = await fixture()
    let manager = await createPublicManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'remember papaya',
        commandId: 'initial'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.at(-1)?.outcome
        ).toBe('completed')
      )
      await manager.send({
        queue: false,
        ...session,
        commandId: 'working',
        prompt: 'working'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('working')
      )
      await manager.stop({ ...session, commandId: 'stop' })
      await manager.send({
        ...session,
        commandId: 'queued',
        prompt: 'gated opening',
        queue: true
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      await manager.stopEverything()
      await manager.close()
      manager = await createPublicManager(options)
      await manager.send({
        queue: false,
        ...session,
        commandId: 'next',
        prompt: 'queue report after reopening'
      })
      await vi.waitFor(async () => {
        const rows: PublicEntry[] = []
        await manager.read(session, row => {
          rows.push(row)
        })
        expect(rows).toContainEqual(
          expect.objectContaining({
            type: 'message.resolved',
            messageId: 'queued',
            outcome: expect.stringMatching(/^(unknown|delivered)$/)
          })
        )
      })
      expect(
        (await readFile(join(base, 'prompt-writes'), 'utf8'))
          .trim()
          .split('\n')
          .filter(id => id === 'queued')
      ).toHaveLength(1)
    } finally {
      await manager.close()
    }
  },
  15_000
)

test.skipIf(keeperBinary === null)(
  'a model change still applies when its turn ends before the write',
  async () => {
    const { base, options, bundle } = await fixture()
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      changeModel: true
    })
    const encode = bundle.agent.driver.encode
    const pause = new Int32Array(new SharedArrayBuffer(4))
    bundle.agent.driver.encode = (state, command, id) => {
      if (command.type === 'set-model') {
        writeFileSync(join(base, 'finish-autonomous'), '')
        const marker = join(base, 'autonomous-ended')
        const deadline = Date.now() + 2_000
        while (!existsSync(marker)) {
          if (Date.now() > deadline)
            throw new Error('The fixture turn did not end.')
          Atomics.wait(pause, 0, 0, 5)
        }
        // The child has written the turn end. Give Keeper time to record it
        // before this command's note, so the fence sees the ended turn.
        Atomics.wait(pause, 0, 0, 30)
      }
      return encode(state, command, id)
    }
    const manager = await createSessionManager({
      ...options,
      providers: [withTestServices(bundle, service)]
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'finishes on its own',
        commandId: 'working'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('working')
      )
      await expect(
        manager.changeSelection({ ...session, model: 'new' })
      ).resolves.toMatchObject({ model: 'new' })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      expect(await manager.getSession(session)).toMatchObject({ model: 'new' })
      const db = new DatabaseSync(
        join(base, 'data', 'sessions', session.sessionId, 'session.sqlite'),
        { readOnly: true }
      )
      try {
        const entries = db
          .prepare('SELECT value FROM commands')
          .all()
          .map(row => deserialize(row['value'] as Uint8Array))
        expect(
          entries.find(entry => entry.command.type === 'set-model')
        ).toMatchObject({ owningTurnId: null })
      } finally {
        db.close()
      }
    } finally {
      writeFileSync(join(base, 'finish-autonomous'), '')
      await manager.close().catch(() => undefined)
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'a provider checks explicitly requested settings before start or a stopped change',
  async () => {
    const { base, options, bundle } = await fixture()
    const checks: unknown[] = []
    bundle.agent.checkSettings = input => {
      checks.push(input)
      if (Object.hasOwn(input.settings, 'temperature'))
        throw new Error('No place for temperature')
    }
    const manager = await createSessionManager(options)
    try {
      await expect(
        manager.startSession({
          provider: bundle.id,
          model: 'fake-model',
          folder: base,
          prompt: '',
          settings: { temperature: 'high' }
        })
      ).rejects.toThrow('No place for temperature')
      expect(await manager.listSessions()).toHaveLength(0)
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        settings: { permission: 'future' }
      })
      await manager.stopEverything()
      await expect(
        manager.changeSelection({
          ...session,
          model: 'fake-model',
          settings: { temperature: true }
        })
      ).rejects.toThrow('No place for temperature')
      expect((await manager.getSession(session)).settings).toMatchObject({
        permission: 'future'
      })
      await manager.changeSelection({
        ...session,
        model: 'fake-model',
        settings: { temperature: null }
      })
      expect(checks.at(-1)).toMatchObject({ settings: {} })
      expect(checks).toHaveLength(4)
    } finally {
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a provider without a check accepts its own settings',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        settings: { temperature: true }
      })
      expect((await manager.getSession(session)).settings).toMatchObject({
        temperature: true
      })
    } finally {
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a settings change clears a value without restoring a catalogue default',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'work',
        settings: { effort: 'high', permission: 'full' }
      })
      const running = await manager.changeSelection({
        ...session,
        model: 'fake-model',
        settings: { effort: null }
      })
      expect(running.settings).toEqual({ permission: 'full' })
      await manager.stopEverything()
      const stopped = await manager.changeSelection({
        ...session,
        model: 'another-model',
        settings: { permission: null }
      })
      expect(stopped.settings).toEqual({})
    } finally {
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'keeps native memory choice on relaunch',
  async () => {
    const { base, options, bundle } = await fixture()
    const launches: unknown[] = []
    const launch = bundle.agent.launchSpec
    bundle.agent.launchSpec = input => {
      launches.push({
        mode: input.mode,
        vendorTools: input.settings['vendorTools']
      })
      return launch(input)
    }
    const open = () =>
      createPublicManager({
        ...options,
        providers: [
          {
            ...bundle,
            support: {
              ...bundle.support,
              vendorTools: {
                ...bundle.support.vendorTools,
                memory: ['leave', 'off']
              }
            }
          }
        ]
      })
    let manager = await open()
    const session = { sessionId: 'memory-relaunch' }
    const input = {
      ...session,
      provider: bundle.id,
      model: 'fake-model',
      folder: base
    }
    try {
      await manager.startSession({
        ...input,
        vendorTools: { memory: 'off' },
        commandId: 'first',
        prompt: 'remember papaya'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).vendorSessionId).toEqual(
          expect.any(String)
        )
      )
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      await expect(
        manager.startSession({
          ...input,
          vendorTools: { memory: 'leave' },
          prompt: ''
        })
      ).rejects.toMatchObject({ kind: 'unsupported-by-provider' })
      await manager.startSession({
        ...input,
        vendorTools: { helpers: 'off' },
        prompt: ''
      })
      expect((await manager.getSession(session)).vendorTools).toMatchObject({
        helpers: 'off',
        memory: 'off'
      })
      await manager.close()
      manager = await open()
      await manager.send({
        queue: false,
        ...session,
        commandId: 'second',
        prompt: 'again'
      })
      await vi.waitFor(() =>
        expect(launches).toEqual([
          expect.objectContaining({
            mode: 'new',
            vendorTools: expect.objectContaining({ memory: 'off' })
          }),
          expect.objectContaining({
            mode: 'resume',
            vendorTools: expect.objectContaining({ memory: 'off' })
          }),
          expect.objectContaining({
            mode: 'resume',
            vendorTools: expect.objectContaining({ memory: 'off' })
          })
        ])
      )
      expect((await manager.getSession(session)).vendorTools?.memory).toBe(
        'off'
      )
    } finally {
      await manager.close()
    }
  },
  15000
)

test
  .skipIf(keeperBinary === null)
  .each([undefined, { memory: 'leave' } as const])(
  'default memory is absent from saved launch settings (%s)',
  async vendorTools => {
    const { base, options, bundle } = await fixture()
    const launches: unknown[] = []
    const launch = bundle.agent.launchSpec
    bundle.agent.launchSpec = input => {
      launches.push(input.settings['vendorTools'])
      return launch(input)
    }
    const manager = await createPublicManager(options)
    const session = { sessionId: 'memory-default' }
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        vendorTools,
        commandId: 'first',
        prompt: 'remember papaya'
      })
      await vi.waitFor(() => expect(launches).toHaveLength(1))
      expect(launches[0]).toEqual({ helpers: 'leave', questions: 'leave' })
      expect((await manager.getSession(session)).vendorTools).toEqual({
        helpers: 'leave',
        questions: 'leave'
      })
    } finally {
      await manager.close()
    }
  },
  15000
)

test.skipIf(keeperBinary === null)(
  'refuses memory off before saving or launching an unsupported provider',
  async () => {
    const { base, options, bundle } = await fixture()
    const launch = vi.spyOn(bundle.agent, 'launchSpec')
    const manager = await createPublicManager(options)
    try {
      await expect(
        manager.startSession({
          sessionId: 'unsupported-memory',
          provider: bundle.id,
          model: 'fake-model',
          folder: base,
          vendorTools: { memory: 'off' },
          prompt: 'hello'
        })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        provider: bundle.id,
        capability: 'vendorTools'
      })
      expect(await manager.listSessions()).toHaveLength(0)
      expect(launch).not.toHaveBeenCalled()
    } finally {
      await manager.close()
    }
  },
  15000
)

test.skipIf(keeperBinary === null)(
  'a provider that reports only the name uses the session’s selected variant',
  async () => {
    const { base, options, bundle } = await fixture()
    const calls: string[] = []
    const manager = await createPublicManager({
      dataDirectory: options.dataDirectory,
      keeperBinary: options.keeperBinary,
      providers: [bundle],
      hostTools: {
        name: 'app',
        helpers: 'allow',
        tools: [
          {
            id: 'operator',
            name: 'fixture',
            description: 'operator',
            input: z.object({ workspace: z.string() })
          },
          {
            id: 'worker',
            name: 'fixture',
            description: 'worker',
            input: z.object({})
          }
        ],
        async call({ tool }) {
          calls.push(tool)
          return { text: 'ok' }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'helper tool',
        hostTools: ['worker']
      })
      await vi.waitFor(() => expect(calls).toEqual(['worker']))
      expect((await manager.getSession(session)).hostTools).toEqual(['worker'])
      await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'helper tool',
        hostTools: []
      })
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'tool-replies'), 'utf8')).toContain(
          'No such tool: fixture'
        )
      )
      expect(calls).toEqual(['worker'])
    } finally {
      await manager.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'renaming a live tool set restarts only an idle agent',
  async () => {
    const { base, options, bundle } = await fixture()
    const launches: Array<string | undefined> = []
    const liveNames: Array<string | undefined> = []
    const launch = bundle.agent.launchSpec
    bundle.agent.launchSpec = input => {
      launches.push(input.tools.name)
      return launch(input)
    }
    bundle.agent.hostToolChanges = () => 'live-now'
    bundle.agent.turnEnd.withHostTools = body => body
    const encode = bundle.agent.driver.encode
    bundle.agent.driver.encode = (state, command, id) => {
      if (command.type !== 'set-host-tools') return encode(state, command, id)
      liveNames.push(command.tools.name)
      return [
        {
          note: {
            type: 'fixture-tools',
            tools: {
              ...command.tools,
              tools: command.tools.tools.map(tool => ({ ...tool }))
            }
          }
        }
      ]
    }
    const apply = bundle.agent.fold.apply
    bundle.agent.fold.apply = (state, entry, context) => {
      const result = apply(state, entry, context)
      if (entry.kind !== 'note') return result
      const note = JSON.parse(Buffer.from(entry.bytes).toString())
      if (note.note?.type !== 'fixture-tools') return result
      return {
        ...result,
        out: [
          ...result.out,
          {
            type: 'host-tools-result',
            commandId: note.commandId,
            tools: note.note.tools,
            result: { kind: 'applied' }
          }
        ]
      }
    }
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      hostTools: 'changeable'
    })
    const config = {
      ...options,
      providers: [withTestServices(bundle, service)]
    }
    let manager = await createPublicManager({
      ...config,
      hostTools: { ...appTools, name: 'acme' }
    })
    try {
      const idle = await manager.startSession({
        sessionId: 'idle',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        commandId: 'opening',
        prompt: 'remember papaya',
        hostTools: ['one']
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(idle)).state).toBe('idle')
      )
      const original = (await manager.getSession(idle)).process?.pid
      expect(
        await manager.setHostTools({ ...idle, hostTools: ['two'] })
      ).toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession(idle)).process?.pid).toBe(original)
      const busy = await manager.startSession({
        sessionId: 'busy',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'remain active',
        hostTools: ['two']
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(busy)).activeTurnId).not.toBeNull()
      )
      await manager.detach()
      manager = await createPublicManager({
        ...config,
        hostTools: { ...appTools, name: 'acme_tools' }
      })
      expect(
        await manager.setHostTools({
          ...busy,
          hostTools: ['two'],
          ifBusy: 'skip'
        })
      ).toEqual({ changed: false, skippedBusy: true })
      expect((await manager.getSession(busy)).hostTools).toEqual(['two'])
      expect(
        await manager.setHostTools({ ...idle, hostTools: ['two'] })
      ).toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession(idle)).process?.pid).not.toBe(original)
      expect(launches).toEqual(['acme', 'acme', 'acme_tools'])
      expect(liveNames).toEqual(['acme'])
    } finally {
      await manager.close()
    }
  },
  30000
)

test
  .skipIf(keeperBinary === null)
  .each(['launch throws', 'resume refused'] as const)(
  'a failed rename restart keeps the next act-now message and permits a retry: %s',
  async failure => {
    const { base, options, bundle } = await fixture()
    const launches: Array<{ name: string | undefined; mode: string }> = []
    let fail = true
    const launch = bundle.agent.launchSpec
    bundle.agent.launchSpec = async input => {
      launches.push({ name: input.tools.name, mode: input.mode })
      if (fail && input.tools.name === 'acme_tools') {
        fail = false
        if (failure === 'launch throws')
          throw new Error('fixture launch failure')
        const spec = await launch(input)
        return {
          ...spec,
          args: [...spec.args, JSON.stringify({ refuse: true })]
        }
      }
      return launch(input)
    }
    bundle.agent.hostToolChanges = () => 'live-now'
    bundle.agent.turnEnd.withHostTools = body => body
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      hostTools: 'changeable'
    })
    const config = {
      ...options,
      providers: [withTestServices(bundle, service)]
    }
    let manager = await createPublicManager({
      ...config,
      hostTools: { ...appTools, name: 'acme' }
    })
    try {
      const session = await manager.startSession({
        sessionId: 'rename-failure',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        commandId: 'first',
        prompt: 'remember papaya',
        hostTools: ['one']
      })
      await vi.waitFor(async () => {
        expect((await manager.getSession(session)).vendorSessionId).toBeTruthy()
        expect(
          (await manager.readConversation(session)).turns.at(-1)?.outcome
        ).toBe('completed')
      })
      const before = await manager.getSession(session)
      expect(before.vendorSessionId).toBeTruthy()
      await manager.detach()
      manager = await createPublicManager({
        ...config,
        hostTools: { ...appTools, name: 'acme_tools' }
      })
      await expect(
        manager.setHostTools({ ...session, hostTools: ['one'], ifBusy: 'skip' })
      ).rejects.toThrow(
        failure === 'launch throws'
          ? /fixture launch failure/
          : /saved fixture conversation was removed/
      )
      await manager.send({
        queue: false,
        ...session,
        commandId: 'next',
        prompt: 'queue report after rename failure'
      })
      await vi.waitFor(async () =>
        expect((await manager.readConversation(session)).turns).toHaveLength(2)
      )
      expect((await manager.getSession(session)).vendorSessionId).toBe(
        before.vendorSessionId
      )
      expect((await manager.getSession(session)).process?.pid).not.toBe(
        before.process?.pid
      )
      expect(
        (await readFile(join(base, 'prompt-writes'), 'utf8')).trim().split('\n')
      ).toEqual(['first', 'next'])
      expect(launches.map(x => x.name)).toEqual(['acme', 'acme_tools', 'acme'])
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).state).toBe('idle')
      )
      expect(
        await manager.setHostTools({
          ...session,
          hostTools: ['one'],
          ifBusy: 'skip'
        })
      ).toEqual({ changed: true, applies: 'now' })
      expect(launches.map(x => x.name)).toEqual([
        'acme',
        'acme_tools',
        'acme',
        'acme_tools'
      ])
      expect((await manager.getSession(session)).vendorSessionId).toBe(
        before.vendorSessionId
      )
      expect(launches.map(x => x.mode)).toEqual([
        'new',
        'resume',
        'resume',
        'resume'
      ])
    } finally {
      await manager.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'a question answered as soon as a subscriber sees it is answered, not steered',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const route = Promise.withResolvers<string>()
      await manager.subscribe({ ...session, after: null }, entry => {
        // Answer in the same tick the question reaches the subscriber.
        if (entry.type === 'question')
          manager
            .send({ ...session, prompt: 'yes', queue: false })
            .then(route.resolve, route.reject)
      })
      await manager.send({ ...session, prompt: 'ask in turn', queue: false })
      expect(await route.promise).toBe('answered')
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  }
)

const askingSupport = {
  multiple: true,
  multiSelect: true,
  descriptions: true,
  text: true
} as const

test.skipIf(keeperBinary === null)(
  'answerQuestion checks the answers against the ask, answers it once, and records the answers',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager({
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, questions: askingSupport } }
      ]
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const asked = Promise.withResolvers<string>()
      const answered = Promise.withResolvers<PublicEntry>()
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'question') asked.resolve(entry.questionId)
        if (entry.type === 'question.answered') answered.resolve(entry)
      })
      await manager.send({ ...session, prompt: 'ask three', queue: false })
      const questionId = await asked.promise
      const refused = (answers: Record<string, unknown>, id = questionId) =>
        expect(
          manager.answerQuestion({
            ...session,
            questionId: id,
            answers: answers as never
          })
        ).rejects.toMatchObject({ kind: 'invalid-request' })
      await refused({ fruit: { options: ['Banana'] } })
      await refused({ fruit: { options: ['Apple', 'Pear'] } })
      await refused({ days: { text: 'Fridays' } })
      await refused({ colour: { text: 'Red' } })
      await refused({ name: { text: '' } })
      await refused({})
      await refused({ fruit: { options: ['Apple'] } }, 'another-question')
      // Three questions: a plain message can't answer them.
      await expect(
        manager.send({ ...session, prompt: 'Banana', queue: false })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      const input = {
        ...session,
        questionId,
        commandId: 'answer-three',
        metadata: { by: 'test' },
        answers: {
          fruit: { options: ['Pear'] as [string] },
          days: { options: ['Mon', 'Wed'] as [string, string] },
          name: { text: 'Ada' }
        }
      }
      // Two answers at once: one is sent, the other refused.
      const results = await Promise.allSettled([
        manager.answerQuestion(input),
        manager.answerQuestion({
          ...input,
          commandId: 'answer-three-again',
          answers: { name: { text: 'Grace' } }
        })
      ])
      expect(results[0]).toEqual({
        status: 'fulfilled',
        value: { outcome: 'answered' }
      })
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: { kind: 'invalid-request' }
      })
      // The same command again returns its result and sends nothing more.
      await expect(manager.answerQuestion(input)).resolves.toEqual({
        outcome: 'answered'
      })
      const text =
        'Which fruit?\nPear\n\nWhich days?\nMon, Wed\n\nYour name?\nAda'
      // answerQuestion returns once the reply is written to the agent. The
      // agent reports the answer only after recording it, so wait for that.
      expect(await answered.promise).toMatchObject({
        type: 'question.answered',
        questionId,
        answers: input.answers,
        text,
        metadata: { by: 'test' }
      })
      const replies = (await readFile(join(base, 'question-replies'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      expect(replies).toEqual([{ answers: input.answers, text }])
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'declineQuestion declines an ask once, records it, and the next message is a message',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager({
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, questions: askingSupport } }
      ]
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const asked = Promise.withResolvers<string>()
      const answered = Promise.withResolvers<PublicEntry>()
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'question') asked.resolve(entry.questionId)
        if (entry.type === 'question.answered') answered.resolve(entry)
      })
      await manager.send({ ...session, prompt: 'ask three', queue: false })
      const questionId = await asked.promise
      const input = {
        ...session,
        questionId,
        commandId: 'decline-three',
        metadata: { by: 'test' }
      }
      await expect(manager.declineQuestion(input)).resolves.toEqual({
        outcome: 'declined'
      })
      // The same command again returns its result; another is refused.
      await expect(manager.declineQuestion(input)).resolves.toEqual({
        outcome: 'declined'
      })
      await expect(
        manager.answerQuestion({
          ...session,
          questionId,
          answers: { name: { text: 'Ada' } }
        })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      const replies = (await readFile(join(base, 'question-replies'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      expect(replies).toEqual([{ declined: true }])
      expect(await answered.promise).toMatchObject({
        type: 'question.answered',
        questionId,
        outcome: 'declined',
        answers: {},
        text: '',
        metadata: { by: 'test' }
      })
      // Nothing is open: a message sent now is a message.
      expect(
        await manager.send({ ...session, prompt: 'carry on', queue: false })
      ).not.toBe('answered')
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'a plain message answers a single question that takes text; a provider that asks none refuses answerQuestion',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager({
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, questions: askingSupport } }
      ]
    })
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const asked = Promise.withResolvers<string>()
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'question') asked.resolve(entry.questionId)
      })
      await manager.send({ ...session, prompt: 'ask in turn', queue: false })
      const questionId = await asked.promise
      // A message and answerQuestion() at once: only one reaches the harness.
      const results = await Promise.allSettled([
        manager.send({ ...session, prompt: 'yes', queue: false }),
        manager.answerQuestion({
          ...session,
          questionId,
          answers: { '1': { text: 'no' } }
        })
      ])
      expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(
        1
      )
      expect(results.find(item => item.status === 'rejected')).toMatchObject({
        reason: { kind: 'invalid-request' }
      })
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
    const plain = await fixture()
    const refusing = await createSessionManager(plain.options)
    try {
      const session = await refusing.startSession({
        provider: plain.bundle.id,
        model: 'fake-model',
        folder: plain.base,
        prompt: ''
      })
      await expect(
        refusing.answerQuestion({
          ...session,
          questionId: 'any',
          answers: { '1': { text: 'yes' } }
        })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'questions'
      })
    } finally {
      await refusing.stopEverything()
      await refusing.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'an approval answered as soon as a subscriber sees it is accepted',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const answered = Promise.withResolvers<unknown>()
      let asked = false
      await manager.subscribe({ ...session, after: null }, entry => {
        // Answer in the same tick the approval reaches the subscriber.
        if (entry.type === 'approval.requested' && !asked) {
          asked = true
          manager
            .answerApproval({
              ...session,
              approvalId: entry.approvalId,
              commandId: 'answer-at-once',
              choiceId: 'allow'
            })
            .then(answered.resolve, answered.reject)
        }
      })
      await manager.send({
        ...session,
        prompt: 'approve in turn',
        queue: false
      })
      await expect(answered.promise).resolves.toEqual({ outcome: 'approved' })
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a note goes only with a choice that takes one, and is recorded with the decline',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const asked = Promise.withResolvers<string>()
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'approval.requested') asked.resolve(entry.approvalId)
      })
      await manager.send({
        ...session,
        prompt: 'approve in turn',
        queue: false
      })
      const approvalId = await asked.promise
      const note = 'rename it instead'
      await expect(
        manager.answerApproval({
          ...session,
          approvalId,
          commandId: 'note-on-allow',
          choiceId: 'allow',
          note
        })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      const answer = {
        ...session,
        approvalId,
        commandId: 'deny-with-note',
        choiceId: 'deny',
        note
      }
      await expect(manager.answerApproval(answer)).resolves.toEqual({
        outcome: 'declined'
      })
      // The same command with another note is a different request.
      await expect(
        manager.answerApproval({ ...answer, note: 'another' })
      ).rejects.toMatchObject({ refusal: 'command-id-conflict' })
      const resolved: unknown[] = []
      await manager.read({ ...session, after: null }, entry => {
        if (entry.type === 'approval.resolved') resolved.push(entry)
      })
      expect(resolved).toMatchObject([
        { outcome: 'declined', choiceId: 'deny', note }
      ])
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'content goes only with a choice that takes it, unchecked, and is recorded with the approval',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const asked = Promise.withResolvers<string>()
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'approval.requested') asked.resolve(entry.approvalId)
      })
      await manager.send({
        ...session,
        prompt: 'approve in turn',
        queue: false
      })
      const approvalId = await asked.promise
      // Not what the form asks for: that is the harness's to judge.
      const content = { count: 'many', nested: { deep: 1 } }
      await expect(
        manager.answerApproval({
          ...session,
          approvalId,
          commandId: 'content-on-deny',
          choiceId: 'deny',
          content
        })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      const everything = async () => {
        const ids: string[] = []
        await manager.read({ ...session, after: null, raw: true }, entry => {
          ids.push(entry.id)
        })
        return ids
      }
      const before = await everything()
      // Served, the same mixes are refused as here, and nothing is written.
      const endpoint = await serveSessionManager(manager)
      try {
        const client = await connectSessionManager({
          dataDirectory: options.dataDirectory
        })
        const response = { behavior: 'allow' }
        for (const mixed of [
          { response, content },
          { response, choiceId: 'allow', content },
          { response, choiceId: 'allow' },
          { response, note: 'no' },
          { choiceId: 'deny', content }
        ]) {
          const input = { ...session, approvalId, ...mixed } as Parameters<
            typeof manager.answerApproval
          >[0]
          const local = await manager.answerApproval(input).catch(e => e)
          const served = await client.answerApproval(input).catch(e => e)
          expect(local).toMatchObject({ kind: 'invalid-request' })
          expect(served).toMatchObject({
            kind: 'invalid-request',
            message: local.message
          })
        }
      } finally {
        await endpoint.close()
      }
      expect(await everything()).toEqual(before)
      const answer = {
        ...session,
        approvalId,
        commandId: 'allow-with-content',
        choiceId: 'allow',
        content
      }
      await expect(manager.answerApproval(answer)).resolves.toEqual({
        outcome: 'approved'
      })
      await expect(
        manager.answerApproval({ ...answer, content: { count: 1 } })
      ).rejects.toMatchObject({ refusal: 'command-id-conflict' })
      const resolved: unknown[] = []
      await manager.read({ ...session, after: null }, entry => {
        if (entry.type === 'approval.resolved') resolved.push(entry)
      })
      expect(resolved).toMatchObject([
        { outcome: 'approved', choiceId: 'allow', content }
      ])
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'an approval answered before it opens settles when the agent exits first',
  async () => {
    const { base, options, bundle } = await fixture()
    const manager = await createSessionManager(options)
    try {
      const session = await manager.startSession({
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: ''
      })
      const settled = Promise.withResolvers<string>()
      let asked = false
      await manager.subscribe({ ...session, after: null }, entry => {
        if (entry.type === 'approval.requested' && !asked) {
          asked = true
          manager
            .answerApproval({
              ...session,
              approvalId: entry.approvalId,
              commandId: 'answer-then-exit',
              choiceId: 'allow'
            })
            .then(
              () => settled.resolve('resolved'),
              (error: Error) => settled.resolve(error.message)
            )
        }
      })
      // The approval arrives with the agent's exit, so the pump never opens it.
      await manager.send({
        ...session,
        prompt: 'approve then exit',
        queue: false
      })
      expect(await settled.promise).toBe('That approval is no longer open.')
    } finally {
      await manager.stopEverything()
      await manager.close()
    }
  }
)

test.skipIf(keeperBinary === null)(
  "changing which tools are 'allow' restarts an idle agent even when the provider could change tools live, and skips a busy one",
  async () => {
    const { base, options, bundle } = await fixture()
    const liveNames: Array<string | undefined> = []
    bundle.agent.hostToolChanges = () => 'live-now'
    bundle.agent.turnEnd.withHostTools = body => body
    const encode = bundle.agent.driver.encode
    bundle.agent.driver.encode = (state, command, id) => {
      if (command.type !== 'set-host-tools') return encode(state, command, id)
      liveNames.push(command.tools.tools.map(tool => tool.name).join(','))
      return [
        {
          note: {
            type: 'fixture-tools',
            tools: {
              ...command.tools,
              tools: command.tools.tools.map(tool => ({ ...tool }))
            }
          }
        }
      ]
    }
    const apply = bundle.agent.fold.apply
    bundle.agent.fold.apply = (state, entry, context) => {
      const result = apply(state, entry, context)
      if (entry.kind !== 'note') return result
      const note = JSON.parse(Buffer.from(entry.bytes).toString())
      if (note.note?.type !== 'fixture-tools') return result
      return {
        ...result,
        out: [
          ...result.out,
          {
            type: 'host-tools-result',
            commandId: note.commandId,
            tools: note.note.tools,
            result: { kind: 'applied' }
          }
        ]
      }
    }
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      hostTools: 'changeable'
    })
    const manager = await createPublicManager({
      ...options,
      providers: [withTestServices(bundle, service)],
      hostTools: {
        ...appTools,
        tools: [
          {
            name: 'one',
            description: 'Fixture tool',
            input: z.object({}),
            permission: 'allow' as const
          },
          {
            name: 'two',
            description: 'Another fixture tool',
            input: z.object({})
          }
        ]
      }
    })
    try {
      const idle = await manager.startSession({
        sessionId: 'idle',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        commandId: 'opening',
        prompt: 'remember papaya',
        hostTools: ['two']
      })
      // The opening turn has ended, so its conversation can be resumed.
      await vi.waitFor(async () => {
        const rows: string[] = []
        await manager.read(idle, row => {
          rows.push(row.type)
        })
        expect(rows).toContain('turn.completed')
        expect((await manager.getSession(idle)).state).toBe('idle')
      })
      const original = (await manager.getSession(idle)).process?.pid
      // 'one' is allowed: the allowed set changes, so the agent restarts.
      expect(
        await manager.setHostTools({ ...idle, hostTools: ['one', 'two'] })
      ).toEqual({ changed: true, applies: 'now' })
      const restarted = (await manager.getSession(idle)).process?.pid
      expect(restarted).not.toBe(original)
      expect(liveNames).toEqual([])
      // Dropping 'two' keeps the allowed set: the provider's live change.
      expect(
        await manager.setHostTools({ ...idle, hostTools: ['one'] })
      ).toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession(idle)).process?.pid).toBe(restarted)
      expect(liveNames).toEqual(['one'])
      const busy = await manager.startSession({
        sessionId: 'busy',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'remain active',
        hostTools: ['two']
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(busy)).activeTurnId).not.toBeNull()
      )
      expect(
        await manager.setHostTools({
          ...busy,
          hostTools: ['one', 'two'],
          ifBusy: 'skip'
        })
      ).toEqual({ changed: false, skippedBusy: true })
      await expect(
        manager.setHostTools({ ...busy, hostTools: ['one', 'two'] })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      expect((await manager.getSession(busy)).hostTools).toEqual(['two'])
    } finally {
      await manager.close()
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'listWork asks the running harness for the kinds it lists and takes the rest from the record; controls need the agent running',
  async () => {
    const { base, options, bundle } = await fixture()
    const task = {
      workId: 'task-1',
      kind: 'task' as const,
      what: 'command' as const,
      state: 'running' as const,
      command: 'sleep 30',
      raw: { processId: '1' }
    }
    const schedule = {
      workId: 'schedule-1',
      kind: 'schedule' as const,
      state: 'pending' as const,
      when: { kind: 'cron' as const, expression: '*/5 * * * *' },
      raw: { id: 'schedule-1' }
    }
    const requests: unknown[] = []
    const encode = bundle.agent.driver.encode
    bundle.agent.driver.encode = (state, command, id) => {
      if (command.type !== 'work') return encode(state, command, id)
      requests.push(command.request)
      return [
        {
          note: {
            type: 'fixture-work',
            request: JSON.parse(JSON.stringify(command.request))
          }
        }
      ]
    }
    const apply = bundle.agent.fold.apply
    bundle.agent.fold.apply = (state, entry, context) => {
      const result = apply(state, entry, context)
      if (entry.kind !== 'note') return result
      const note = JSON.parse(Buffer.from(entry.bytes).toString())
      if (note.note?.type !== 'fixture-work') return result
      const request = note.note.request
      return {
        ...result,
        out: [
          ...result.out,
          // The harness announced a schedule it can't be asked for.
          {
            type: 'event' as const,
            key: sourceKey({
              anchor: context.anchorAt(0),
              kind: 'work.changed',
              vendorId: schedule.workId
            }),
            event: { type: 'work.changed' as const, work: schedule }
          },
          {
            type: 'work-result' as const,
            commandId: note.commandId,
            result:
              request.op === 'list'
                ? { op: 'list' as const, work: [task] }
                : { op: 'cancel' as const, raw: { terminated: true } }
          }
        ]
      }
    }
    const service = serviceFor(bundle.id, {
      ...noCapabilities,
      work: {
        kinds: ['task', 'schedule'],
        list: ['task'],
        cancel: ['task'],
        cancelAll: false,
        readOutput: false,
        queuedControls: [],
        survivesRestart: [],
        resumesOnReopen: false
      }
    })
    const manager = await createPublicManager({
      ...options,
      providers: [withTestServices(bundle, service)]
    })
    try {
      const session = await manager.startSession({
        sessionId: 'work',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        commandId: 'opening',
        prompt: 'remember papaya'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).state).toBe('idle')
      )
      // First ask: the schedule event arrives with the answer, so only the
      // harness's task is listed; the record has nothing yet.
      expect(await manager.listWork(session)).toEqual({
        work: [{ work: task, from: 'harness' }]
      })
      // Now the record holds the schedule, a kind the harness can't list.
      await vi.waitFor(async () =>
        expect(await manager.listWork(session)).toEqual({
          work: [
            { work: task, from: 'harness' },
            { work: schedule, from: 'record' }
          ]
        })
      )
      expect(
        await manager.cancelWork({ ...session, workId: 'task-1' })
      ).toEqual({ raw: { terminated: true } })
      expect(requests).toContainEqual({ op: 'cancel', workId: 'task-1' })
      await expect(
        manager.readWorkOutput({ ...session, workId: 'task-1' })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'work'
      })
      await expect(manager.cancelAllWork(session)).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'work'
      })
      // With the agent stopped, the list is the record and controls refuse.
      await manager.stopEverything()
      const before = requests.length
      expect(await manager.listWork(session)).toEqual({
        work: [{ work: schedule, from: 'record' }]
      })
      await expect(
        manager.cancelWork({ ...session, workId: 'task-1' })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      expect(requests.length).toBe(before)
    } finally {
      await manager.close()
    }
  },
  30000
)

/** Pause a real Keeper's first replay watch after its lease has been taken. */
const pauseStartupReplay = (sessionId: string) => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<'resume' | 'fail' | 'closed'>()
  let intercepted = false
  const connect = keeperClient.connectKeeper
  const spy = vi
    .spyOn(keeperClient, 'connectKeeper')
    .mockImplementation(async (...args) => {
      const keeper = await connect(...args)
      if (keeper === null || intercepted || basename(args[0]) !== sessionId)
        return keeper
      intercepted = true
      const { watch, close } = keeper
      return Object.assign(keeper, {
        async *watch(from: Parameters<typeof watch>[0]) {
          entered.resolve()
          const action = await gate.promise
          if (action === 'fail') throw new Error('Paused replay failed.')
          if (action === 'resume') yield* watch(from)
        },
        close(reason?: unknown) {
          gate.resolve('closed')
          close(reason)
        }
      })
    })
  return {
    entered: entered.promise,
    finish: gate.resolve,
    restore: () => spy.mockRestore()
  }
}

test.skipIf(keeperBinary === null)(
  'opens while replay is paused, keeps old messages held, and sends and stops in order',
  async () => {
    const { base, options, bundle } = await fixture()
    let manager = await createSessionManager(options)
    const quit = { sessionId: 'slow-replay' }
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...quit,
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'gated opening',
        commandId: 'first'
      })
      const fast = await manager.startSession({
        sessionId: 'fast-replay',
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: '',
        commandId: 'fast-start'
      })
      await vi.waitFor(() => stat(join(base, 'agent-opening')))
      await manager.send({
        ...quit,
        prompt: 'queue report older',
        commandId: 'older'
      })
      await manager.detach()
      const keeper = await connectKeeper(
        join(options.dataDirectory, 'sessions', quit.sessionId)
      )
      if (keeper === null) throw new Error('Missing replay Keeper.')
      try {
        const before = (await keeper.identify()).durableSeq ?? -1
        await writeFile(join(base, 'finish-opening'), '')
        await vi.waitFor(async () =>
          expect((await keeper.identify()).durableSeq).toBeGreaterThan(before)
        )
      } finally {
        keeper.close()
      }

      pause = pauseStartupReplay(quit.sessionId)
      const caughtUp = vi.fn()
      manager = await createSessionManager({ ...options, onCaughtUp: caughtUp })
      await pause.entered
      expect(await manager.getSession(quit)).toMatchObject({
        catchingUp: true,
        state: 'idle',
        queueHold: 'opened'
      })
      expect(await manager.listSessions()).toContainEqual(
        expect.objectContaining({
          ...quit,
          catchingUp: true
        })
      )
      const entries: PublicEntry[] = []
      await manager.subscribe({ ...quit, after: null }, entry => {
        entries.push(entry)
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(fast)).catchingUp).toBeUndefined()
      )
      await expect(
        manager.releaseQueue({ ...quit, commandId: 'early-release' })
      ).resolves.toBe('released')
      const newSend = {
        ...quit,
        prompt: 'queue report newer',
        commandId: 'newer',
        queue: false
      }
      await expect(manager.send(newSend)).resolves.toBe('queued')
      await expect(manager.send(newSend)).resolves.toBe('queued')
      const stopped = manager.stop({ ...quit, commandId: 'stop-during-replay' })
      void stopped.catch(() => {})
      expect(await manager.getSession(quit)).toMatchObject({
        queueHold: 'stopped'
      })
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'first\n'
      )
      pause.finish('resume')
      await expect(stopped).resolves.toBe('stopped')
      expect(
        caughtUp.mock.calls.filter(
          ([event]) => event.sessionId === quit.sessionId
        )
      ).toHaveLength(1)
      expect((await manager.getSession(quit)).catchingUp).toBeUndefined()
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'first\n'
      )
      await expect(
        manager.releaseQueue({ ...quit, commandId: 'after-stop' })
      ).resolves.toBe('released')
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'first\nolder\nnewer\n'
        )
      )
      await vi.waitFor(() => {
        const users = entries.flatMap(entry =>
          entry.type === 'message.user' ? [entry.messageId] : []
        )
        expect(users).toEqual(['first', 'older', 'newer'])
      })
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'an answer sent during startup replay reaches the harness once without a catch-up observer',
  async () => {
    const { base, options, bundle } = await fixture()
    const configured = {
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, questions: askingSupport } }
      ]
    }
    let manager = await createSessionManager(configured)
    const session = { sessionId: 'replay-question' }
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'ask three',
        commandId: 'ask'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).pendingQuestionId).toBe(
          'three-question'
        )
      )
      await manager.detach()

      pause = pauseStartupReplay(session.sessionId)
      manager = await createSessionManager(configured)
      await pause.entered
      const answer = {
        ...session,
        questionId: 'three-question',
        commandId: 'answer-on-open',
        answers: {
          fruit: { options: ['Pear'] as [string] },
          days: { options: ['Mon', 'Wed'] as [string, string] },
          name: { text: 'Ada' }
        }
      }
      const answering = manager.answerQuestion(answer)
      void answering.catch(() => {})
      const send = {
        ...session,
        commandId: 'after-answer',
        prompt: 'queue report after answer'
      }
      await expect(manager.send(send)).resolves.toBe('queued')
      await expect(stat(join(base, 'question-replies'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      pause.finish('resume')
      await expect(answering).resolves.toEqual({ outcome: 'answered' })
      await expect(manager.answerQuestion(answer)).resolves.toEqual({
        outcome: 'answered'
      })
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'ask\nafter-answer\n'
        )
      )
      expect(
        (await readFile(join(base, 'question-replies'), 'utf8'))
          .trim()
          .split('\n')
      ).toHaveLength(1)
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null).each(['fail', 'close', 'detach'] as const)(
  'startup replay can %s after the manager opens',
  async action => {
    const { base, options, bundle } = await fixture()
    const session = { sessionId: 'interrupted-replay' }
    const first = await createSessionManager(options)
    await first.startSession({
      ...session,
      provider: bundle.id,
      model: 'fake-model',
      folder: base,
      prompt: 'working',
      commandId: 'opening'
    })
    await vi.waitFor(async () =>
      expect((await first.getSession(session)).activeTurnId).toBe('opening')
    )
    await first.detach()

    const pause = pauseStartupReplay(session.sessionId)
    const caughtUp = vi.fn()
    const manager = await createSessionManager({
      ...options,
      onCaughtUp: caughtUp
    })
    try {
      await pause.entered
      const send = {
        ...session,
        commandId: 'still-queued',
        prompt: 'queue report pending'
      }
      await expect(manager.send(send)).resolves.toBe('queued')
      if (action === 'fail') {
        pause.finish('fail')
        await vi.waitFor(() =>
          expect(caughtUp).toHaveBeenCalledExactlyOnceWith(session)
        )
        expect(await manager.getSession(session)).toMatchObject({
          state: 'failed',
          failure: expect.any(Object)
        })
        expect((await manager.getSession(session)).catchingUp).toBeUndefined()
      } else {
        const stop = manager.stop({ ...session, commandId: 'waiting-stop' })
        const rejected = expect(stop).rejects.toMatchObject({
          kind: 'hyper-unavailable'
        })
        await manager[action]()
        await rejected
        expect(caughtUp).not.toHaveBeenCalled()
        if (action === 'detach') {
          pause.restore()
          const reopened = await createSessionManager(options)
          try {
            await reopened.stop(session)
            await expect(
              reopened.releaseQueue({
                ...session,
                commandId: 'release-on-reopen'
              })
            ).resolves.toBe('released')
            await vi.waitFor(async () =>
              expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
                'opening\nstill-queued\n'
              )
            )
          } finally {
            await reopened.close()
          }
        }
      }
      if (action !== 'detach')
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\n'
        )
    } finally {
      pause.finish('resume')
      pause.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'opening waits for the lease rather than a 250 ms replay stall',
  async () => {
    const { base, options, bundle } = await fixture()
    const session = { sessionId: 'startup-timing' }
    let manager = await createSessionManager(options)
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        model: 'fake-model',
        folder: base,
        prompt: 'working',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('opening')
      )
      const elapsed: number[] = []
      for (const waitForReplay of [false, true]) {
        await manager.detach()
        const pause = pauseStartupReplay(session.sessionId)
        const create = keeperHost.createKeeperHost
        // The prior startup boundary used the host's full attach result.
        const baseline = waitForReplay
          ? vi
              .spyOn(keeperHost, 'createKeeperHost')
              .mockImplementation(input => {
                const host = create(input)
                const attach = host.attach
                return Object.assign(host, {
                  attach: ({
                    onAcquired: _onAcquired,
                    ...rest
                  }: Parameters<typeof attach>[0]) => attach(rest)
                })
              })
          : undefined
        try {
          const startupReport = vi.fn()
          let opened = false
          const started = performance.now()
          const opening = createSessionManager({
            ...options,
            startupReport
          }).then(value => {
            elapsed.push(performance.now() - started)
            opened = true
            manager = value
          })
          await pause.entered
          await delay(250)
          const openedWhilePaused = opened
          expect(startupReport).not.toHaveBeenCalled()
          pause.finish('resume')
          await opening
          expect(openedWhilePaused).toBe(!waitForReplay)
          if (!waitForReplay) {
            await vi.waitFor(() =>
              expect(startupReport).toHaveBeenCalledTimes(1)
            )
            const report = String(startupReport.mock.calls[0]?.[0].message)
            const histogram = report.match(
              /catch-up-histogram lt10ms=0 lt100ms=0 lt1s=(\d+) lt3s=(\d+) lt10s=(\d+) gte10s=(\d+) maxMs=([\d.]+) incomplete=0/
            )
            expect(histogram).not.toBeNull()
            const [, lt1s, lt3s, lt10s, gte10s, maxMs] = histogram ?? []
            expect(
              [lt1s, lt3s, lt10s, gte10s]
                .map(Number)
                .reduce((sum, count) => sum + count)
            ).toBe(1)
            expect(Number(maxMs)).toBeGreaterThan(240)
          }
          await vi.waitFor(async () =>
            expect(
              (await manager.getSession(session)).catchingUp
            ).toBeUndefined()
          )
        } finally {
          pause.finish('resume')
          pause.restore()
          baseline?.mockRestore()
        }
      }
      const [current, previous] = elapsed
      if (current === undefined || previous === undefined)
        throw new Error('Both startup timings must be recorded.')
      console.info(
        'Startup with 250 ms paused Keeper replay: %d ms at lease acquisition, %d ms at full attach.',
        Math.round(current),
        Math.round(previous)
      )
    } finally {
      await manager.close()
    }
  },
  30_000
)

test
  .skipIf(keeperBinary === null)
  .each(['callback', 'read', 'reopen'] as const)(
  'a direct send from the catch-up %s waits behind the startup FIFO',
  async from => {
    const { base, options, bundle } = await fixture()
    const session = { sessionId: 'replay-fifo' }
    let manager = await createSessionManager(options)
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        folder: base,
        model: 'fake-model',
        prompt: 'queue report initial',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.at(-1)?.outcome
        ).toBe('completed')
      )
      await manager.detach()
      pause = pauseStartupReplay(session.sessionId)
      const second = {
        ...session,
        prompt: 'queue report B',
        commandId: 'B',
        queue: false
      }
      const ready = Promise.withResolvers<void>()
      const sent = Promise.withResolvers<unknown>()
      void sent.promise.catch(() => {})
      manager = await createSessionManager({
        ...options,
        onCaughtUp() {
          if (from === 'callback')
            void manager.send(second).then(sent.resolve, sent.reject)
          ready.resolve()
        }
      })
      await pause.entered
      expect((await manager.getSession(session)).catchingUp).toBe(true)
      await expect(
        manager.send({
          ...session,
          prompt: 'queue report A',
          commandId: 'A',
          queue: false
        })
      ).resolves.toBe('queued')
      if (from === 'reopen') {
        await manager.close()
        pause.restore()
        manager = await createSessionManager(options)
        void manager.send(second).then(sent.resolve, sent.reject)
      } else {
        pause.finish('resume')
      }
      if (from === 'read') {
        await ready.promise
        expect((await manager.getSession(session)).catchingUp).toBeUndefined()
        void manager.send(second).then(sent.resolve, sent.reject)
      }
      await sent.promise
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\nA\nB\n'
        )
      )
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'Stop during startup replay holds a host-deferred prompt after early release',
  async () => {
    const { base, options, bundle } = await fixture()
    const session = { sessionId: 'replay-deferred-stop' }
    let manager = await createSessionManager(options)
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        folder: base,
        model: 'fake-model',
        prompt: 'queue report initial',
        commandId: 'initial'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.readConversation(session)).turns.at(-1)?.outcome
        ).toBe('completed')
      )
      await manager.detach()
      const store = DurableSessionStore.open(
        join(options.dataDirectory, 'sessions', session.sessionId)
      )
      try {
        store.queueCommand(
          {
            id: 'host-deferred',
            command: { type: 'prompt', text: 'queue report host-deferred' },
            owningTurnId: null,
            queued: undefined
          },
          0
        )
      } finally {
        store.close()
      }
      pause = pauseStartupReplay(session.sessionId)
      manager = await createSessionManager(options)
      await pause.entered
      expect((await manager.getSession(session)).catchingUp).toBe(true)
      await expect(
        manager.releaseQueue({ ...session, commandId: 'early-release' })
      ).resolves.toBe('released')
      expect((await manager.getSession(session)).queueHold).toBeNull()
      const stopping = manager.stop({ ...session, commandId: 'deferred-stop' })
      void stopping.catch(() => {})
      expect((await manager.getSession(session)).queueHold).toBe('stopped')
      pause.finish('resume')
      await expect(stopping).resolves.toBe('stopped')
      expect((await manager.getSession(session)).queueHold).toBe('stopped')
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'initial\n'
      )
      await expect(
        manager.releaseQueue({ ...session, commandId: 'later-release' })
      ).resolves.toBe('released')
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'initial\nhost-deferred\n'
        )
      )
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null)(
  'setGoal waits for startup replay to fold a turn that ended while detached',
  async () => {
    const { base, options, bundle } = await fixture()
    const configured = {
      ...options,
      providers: [
        {
          ...bundle,
          support: {
            ...bundle.support,
            goals: {
              setStartsTurn: false,
              acrossTurns: false,
              state: false,
              pause: false,
              tokenBudget: false
            }
          }
        }
      ]
    }
    const session = { sessionId: 'replay-goal' }
    let manager = await createSessionManager(configured)
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        folder: base,
        model: 'fake-model',
        prompt: 'finishes on its own',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('opening')
      )
      await manager.detach()
      const keeper = await connectKeeper(
        join(options.dataDirectory, 'sessions', session.sessionId)
      )
      if (keeper === null) throw new Error('Missing replay Keeper.')
      try {
        const before = (await keeper.identify()).durableSeq ?? -1
        await writeFile(join(base, 'finish-autonomous'), '')
        await vi.waitFor(async () =>
          expect((await keeper.identify()).durableSeq).toBeGreaterThan(before)
        )
      } finally {
        keeper.close()
      }
      pause = pauseStartupReplay(session.sessionId)
      manager = await createSessionManager(configured)
      await pause.entered
      expect(await manager.getSession(session)).toMatchObject({
        catchingUp: true,
        activeTurnId: 'opening'
      })
      const goal = manager.setGoal({
        ...session,
        commandId: 'set-after-replay',
        objective: 'finish the work'
      })
      const applied = expect(goal).resolves.toEqual({
        goal: null,
        turnId: null
      })
      await expect(stat(join(base, 'goal-writes'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      pause.finish('resume')
      await applied
      expect(await readFile(join(base, 'goal-writes'), 'utf8')).toBe(
        'set-after-replay\n'
      )
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test
  .skipIf(keeperBinary === null)
  .each(['during replay', 'before detach'] as const)(
  'a ready text reply bypasses prompts queued %s',
  async queuedWhen => {
    const { base, options, bundle } = await fixture()
    const configured = {
      ...options,
      providers: [
        { ...bundle, support: { ...bundle.support, questions: askingSupport } }
      ]
    }
    const session = { sessionId: 'replay-text-reply' }
    const prompt = {
      ...session,
      commandId: 'waiting',
      prompt: 'queue report waiting'
    }
    let manager = await createSessionManager(configured)
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        folder: base,
        model: 'fake-model',
        prompt: 'ask in turn',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).pendingQuestionId).toBe(
          'in-turn-question'
        )
      )
      if (queuedWhen === 'before detach')
        await expect(manager.send(prompt)).resolves.toBe('queued')
      await manager.detach()
      pause = pauseStartupReplay(session.sessionId)
      const ready = Promise.withResolvers<void>()
      manager = await createSessionManager({
        ...configured,
        onCaughtUp: () => ready.resolve()
      })
      await pause.entered
      if (queuedWhen === 'during replay')
        await expect(manager.send({ ...prompt, queue: false })).resolves.toBe(
          'queued'
        )
      pause.finish('resume')
      await ready.promise
      expect(await manager.getSession(session)).toMatchObject({
        pendingQuestionId: 'in-turn-question'
      })
      expect((await manager.getSession(session)).catchingUp).toBeUndefined()
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'opening\n'
      )
      const reply = {
        ...session,
        commandId: 'text-reply',
        prompt: 'yes',
        queue: false
      }
      await expect(manager.send(reply)).resolves.toBe('answered')
      await expect(manager.send(reply)).resolves.toBe('answered')
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\nwaiting\n'
        )
      )
      expect(
        (await readFile(join(base, 'text-question-replies'), 'utf8'))
          .trim()
          .split('\n')
      ).toHaveLength(1)
    } finally {
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)

test.skipIf(keeperBinary === null).each(['active', 'idle'] as const)(
  'a saved unsubmitted prompt joins the startup FIFO under its original Keeper command (%s at ready)',
  async atReady => {
    const { base, options, bundle } = await fixture()
    const configured = {
      ...options,
      providers: [
        {
          ...bundle,
          support: {
            ...bundle.support,
            queuedPromptFormat: 'content-blocks' as const
          }
        }
      ]
    }
    const session = { sessionId: 'replay-retry-owner' }
    let manager = await createSessionManager(configured)
    let pause: ReturnType<typeof pauseStartupReplay> | undefined
    const lookupStarted = Promise.withResolvers<void>()
    const resumeLookup = Promise.withResolvers<void>()
    let restoreLookup: (() => void) | undefined
    try {
      await manager.startSession({
        ...session,
        provider: bundle.id,
        folder: base,
        model: 'fake-model',
        prompt: 'finishes on its own',
        commandId: 'opening'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('opening')
      )
      await manager.detach()
      const store = DurableSessionStore.open(
        join(options.dataDirectory, 'sessions', session.sessionId)
      )
      const command = { type: 'prompt', text: 'queue report B' } as const
      try {
        store.appendHistory('direct-intent-B', [
          {
            id: 'direct-intent-B',
            formatVersion: 1,
            sessionId: session.sessionId,
            at: Date.now(),
            type: 'command',
            command: 'send',
            state: 'intent',
            commandId: 'B',
            text: command.text,
            queue: false
          }
        ])
        await store.ledger.saveCommand({
          id: 'B',
          command,
          owningTurnId: null,
          unsubmitted: true,
          writes: [
            {
              connection: stdio,
              bytes: Buffer.from(JSON.stringify({ id: 'B', command }) + '\n')
            }
          ]
        })
      } finally {
        store.close()
      }
      if (atReady === 'idle') {
        const keeper = await connectKeeper(
          join(options.dataDirectory, 'sessions', session.sessionId)
        )
        if (keeper === null) throw new Error('Missing replay Keeper.')
        try {
          const before = (await keeper.identify()).durableSeq ?? -1
          await writeFile(join(base, 'finish-autonomous'), '')
          await vi.waitFor(async () =>
            expect((await keeper.identify()).durableSeq).toBeGreaterThan(before)
          )
        } finally {
          keeper.close()
        }
        const create = keeperHost.createKeeperHost
        const spy = vi
          .spyOn(keeperHost, 'createKeeperHost')
          .mockImplementation(input => {
            const host = create(input)
            const read = host.readCommand
            return Object.assign(host, {
              async readCommand(...args: Parameters<typeof read>) {
                if (args[0] === session.sessionId && args[1] === 'B') {
                  lookupStarted.resolve()
                  await resumeLookup.promise
                }
                return read(...args)
              }
            })
          })
        restoreLookup = () => spy.mockRestore()
      }
      pause = pauseStartupReplay(session.sessionId)
      manager = await createSessionManager(configured)
      await pause.entered
      await expect(
        manager.send({
          ...session,
          commandId: 'A',
          prompt: atReady === 'idle' ? 'gated opening' : 'queue report A',
          queue: false
        })
      ).resolves.toBe('queued')
      const retry = {
        ...session,
        commandId: 'B',
        prompt: command.text,
        queue: false
      }
      const sent = manager.send(retry)
      void sent.catch(() => {})
      pause.finish('resume')
      if (atReady === 'idle') {
        await lookupStarted.promise
        // Let the pump and the queue worker run while B still has no queue row.
        await vi.waitFor(
          async () =>
            expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
              'opening\nA\n'
            ),
          { timeout: 2_000 }
        )
        resumeLookup.resolve()
        await expect(sent).resolves.toBe('queued')
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\nA\n'
        )
        await writeFile(join(base, 'end-after-opening'), '')
        await writeFile(join(base, 'finish-opening'), '')
      } else {
        await expect(sent).resolves.toBe('queued')
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\n'
        )
        await writeFile(join(base, 'finish-autonomous'), '')
      }
      await vi.waitFor(async () =>
        expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
          'opening\nA\nB\n'
        )
      )
      await manager.send(retry)
      expect(await readFile(join(base, 'prompt-writes'), 'utf8')).toBe(
        'opening\nA\nB\n'
      )
    } finally {
      resumeLookup.resolve()
      restoreLookup?.()
      pause?.finish('resume')
      pause?.restore()
      await manager.close()
    }
  },
  30_000
)
