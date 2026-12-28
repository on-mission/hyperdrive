import { describe, expect, test } from 'vitest'
import { windowsTreeMembers } from '../index.js'

const at = (pid: number, parentPid: number, created: string) => ({
  pid,
  parentPid,
  created
})

describe('windowsTreeMembers', () => {
  test.each([
    {
      name: 'the leader alive, with no child',
      processes: [at(10, 1, '1000'), at(99, 1, '1500')],
      members: [10]
    },
    {
      name: 'the leader alive with a child and a grandchild',
      processes: [at(10, 1, '1000'), at(11, 10, '2000'), at(12, 11, '3000')],
      members: [10, 11, 12]
    },
    {
      name: 'an orphaned child of a dead leader',
      processes: [at(11, 10, '2000'), at(99, 1, '1500')],
      members: [11]
    },
    {
      name: 'a child whose parent pid was reused: created before the recorded parent',
      processes: [at(11, 10, '900')],
      members: []
    },
    {
      name: 'a stranger that took the leader’s pid, and its own children',
      processes: [at(10, 1, '5000'), at(11, 10, '6000'), at(12, 10, '2000')],
      members: [12]
    }
  ])('$name', ({ processes, members }) => {
    expect(windowsTreeMembers(10, '1000', processes)).toEqual(members)
  })

  test('a start recorded to 100 ns still matches CIM’s whole microseconds', () => {
    expect(windowsTreeMembers(10, '1009', [at(10, 1, '1000')])).toEqual([10])
  })
})
