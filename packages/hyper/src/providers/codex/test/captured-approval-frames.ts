// Representative Codex approval frames with synthetic identifiers and clocks.

// The supervised `pwd` command request.
export const commandRequest = {
  method: 'item/commandExecution/requestApproval',
  id: 0,
  params: {
    kind: 'command',
    threadId: '00000000-0000-4000-8000-000000000052',
    turnId: '00000000-0000-4000-8000-000000000053',
    itemId: 'exec-00000000-0000-4000-8000-000000000054',
    startedAtMs: 1700000000000,
    environmentId: 'local',
    command: '/bin/zsh -lc pwd',
    cwd: '/work',
    commandActions: [
      {
        type: 'unknown',
        command: 'pwd'
      }
    ],
    proposedExecpolicyAmendment: ['pwd'],
    availableDecisions: [
      'accept',
      {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: ['pwd']
        }
      },
      'cancel'
    ]
  }
}

// Codex closes request 0.
export const commandResolved = {
  method: 'serverRequest/resolved',
  params: {
    threadId: '00000000-0000-4000-8000-000000000052',
    requestId: 0
  },
  emittedAtMs: 1796792186192
}

// The file change for a.txt starts; its paths live here, not on the request.
export const fileStartedA = {
  method: 'item/started',
  params: {
    item: {
      type: 'fileChange',
      id: 'exec-00000000-0000-4000-8000-000000000055',
      changes: [
        {
          path: '/work/a.txt',
          kind: {
            type: 'add'
          },
          diff: 'hi\n'
        }
      ],
      status: 'inProgress',
      startedAtMs: 1700000000001,
      completedAtMs: null
    },
    threadId: '00000000-0000-4000-8000-000000000056',
    turnId: '00000000-0000-4000-8000-000000000057',
    startedAtMs: 1700000000001
  },
  emittedAtMs: 1796792191132
}

// The approval request for the a.txt change.
export const fileRequestA = {
  method: 'item/fileChange/requestApproval',
  id: 1,
  params: {
    threadId: '00000000-0000-4000-8000-000000000056',
    turnId: '00000000-0000-4000-8000-000000000057',
    itemId: 'exec-00000000-0000-4000-8000-000000000055',
    startedAtMs: 1700000000002,
    reason: null,
    grantRoot: null
  }
}

// Codex closes request 1.
export const fileResolvedA = {
  method: 'serverRequest/resolved',
  params: {
    threadId: '00000000-0000-4000-8000-000000000056',
    requestId: 1
  },
  emittedAtMs: 1796792191134
}

// The file change for b.txt starts.
export const fileStartedB = {
  method: 'item/started',
  params: {
    item: {
      type: 'fileChange',
      id: 'exec-00000000-0000-4000-8000-000000000058',
      changes: [
        {
          path: '/work/b.txt',
          kind: {
            type: 'add'
          },
          diff: 'hi\n'
        }
      ],
      status: 'inProgress',
      startedAtMs: 1700000000003,
      completedAtMs: null
    },
    threadId: '00000000-0000-4000-8000-000000000056',
    turnId: '00000000-0000-4000-8000-000000000057',
    startedAtMs: 1700000000003
  },
  emittedAtMs: 1796792192777
}

// The approval request for the b.txt change.
export const fileRequestB = {
  method: 'item/fileChange/requestApproval',
  id: 2,
  params: {
    threadId: '00000000-0000-4000-8000-000000000056',
    turnId: '00000000-0000-4000-8000-000000000057',
    itemId: 'exec-00000000-0000-4000-8000-000000000058',
    startedAtMs: 1700000000004,
    reason: null,
    grantRoot: null
  }
}

// The supervised `ls` command request.
export const lsRequest = {
  method: 'item/commandExecution/requestApproval',
  id: 4,
  params: {
    kind: 'command',
    threadId: '00000000-0000-4000-8000-000000000059',
    turnId: '00000000-0000-4000-8000-000000000060',
    itemId: 'exec-00000000-0000-4000-8000-000000000061',
    startedAtMs: 1700000000005,
    environmentId: 'local',
    command: '/bin/zsh -lc ls',
    cwd: '/work',
    commandActions: [
      {
        type: 'listFiles',
        command: 'ls',
        path: null
      }
    ],
    proposedExecpolicyAmendment: ['ls'],
    availableDecisions: [
      'accept',
      {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: ['ls']
        }
      },
      'cancel'
    ]
  }
}

// Codex closes request 4 after its decline.
export const lsResolved = {
  method: 'serverRequest/resolved',
  params: {
    threadId: '00000000-0000-4000-8000-000000000059',
    requestId: 4
  },
  emittedAtMs: 1796792200232
}

// The model asks for its next command after the decline.
export const nextRequest = {
  method: 'item/commandExecution/requestApproval',
  id: 5,
  params: {
    kind: 'command',
    threadId: '00000000-0000-4000-8000-000000000059',
    turnId: '00000000-0000-4000-8000-000000000060',
    itemId: 'exec-00000000-0000-4000-8000-000000000062',
    startedAtMs: 1700000000006,
    environmentId: 'local',
    command: '/bin/zsh -lc pwd',
    cwd: '/work',
    commandActions: [
      {
        type: 'unknown',
        command: 'pwd'
      }
    ],
    proposedExecpolicyAmendment: ['pwd'],
    availableDecisions: [
      'accept',
      {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: ['pwd']
        }
      },
      'cancel'
    ]
  }
}

// The turn of the `pwd` request starts.
export const commandTurnStarted = {
  method: 'turn/started',
  params: {
    threadId: '00000000-0000-4000-8000-000000000052',
    turn: {
      id: '00000000-0000-4000-8000-000000000053',
      rootTurnId: '00000000-0000-4000-8000-000000000053',
      items: [],
      itemsView: 'notLoaded',
      status: 'inProgress',
      error: null,
      startedAt: 1796792182,
      completedAt: null,
      durationMs: null
    }
  },
  emittedAtMs: 1796792182185
}

// The turn of the `pwd` request completes.
export const commandTurnCompleted = {
  method: 'turn/completed',
  params: {
    threadId: '00000000-0000-4000-8000-000000000052',
    turn: {
      id: '00000000-0000-4000-8000-000000000053',
      rootTurnId: '00000000-0000-4000-8000-000000000053',
      items: [
        {
          type: 'agentMessage',
          moderation: null,
          id: 'msg_fixture_000000000000000000000000000000000000000063',
          text: '`pwd` didn’t run because execution approval was denied. The session reports the working directory as `/work`.',
          phase: 'final_answer',
          memoryCitation: null,
          delivery: null,
          questions: null,
          startedAtMs: 1700000000007,
          completedAtMs: 1796792187867
        }
      ],
      itemsView: 'summary',
      status: 'completed',
      error: null,
      startedAt: 1796792182,
      completedAt: 1796792187,
      durationMs: 5826
    }
  },
  emittedAtMs: 1796792187876
}
