import { expect, test } from 'vitest'
import { approvalRequest } from '../approval.js'

/**
 * agy asks permission for a host tool under the name `mcp_<server>_<tool>`.
 * The approval names the consumer's tool and server, so the consumer can tell
 * its own tool from a shell command.
 */

const request = {
  sessionId: 'v1',
  toolCall: {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'mcp_acme_read_host_word',
    args: { toolSummary: 'Read word from acme server' },
    status: 'pending',
    kind: 'other',
    title: 'Run mcp_acme_read_host_word',
    rawInput: {}
  },
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
  ]
}

test('a host-tool approval names the consumer tool and its server', () => {
  expect(
    approvalRequest(request as never, {
      server: 'acme',
      selected: ['read_host_word']
    }).subject
  ).toEqual({ kind: 'mcp-tool', tool: 'read_host_word', server: 'acme' })
})
