import { describe, expect, test } from 'vitest'
import { type ExecutableHost, findExecutableIn } from '../index.js'

// A machine whose only files are `present`, searched as `os`.
const machine = (
  os: ExecutableHost['os'],
  path: string,
  present: readonly string[]
): ExecutableHost => ({
  os,
  path,
  home: os === 'windows' ? 'C:\\Users\\a' : '/home/a',
  isFile: file => present.includes(file),
  isExecutable: file => present.includes(file)
})

const searched = (host: ExecutableHost, name: string): string[] => {
  const tried: string[] = []
  const probe: ExecutableHost = {
    ...host,
    isFile: file => {
      tried.push(file)
      return false
    },
    isExecutable: file => {
      tried.push(file)
      return false
    }
  }
  expect(() => findExecutableIn({ name }, probe)).toThrow()
  return tried
}

describe('findExecutableIn', () => {
  test('Windows tries .exe then .com in each PATH folder, then the vendor folders', () => {
    const tried = searched(
      machine('windows', '"C:\\Tools";D:\\bin;', []),
      'claude'
    )
    expect(tried.slice(0, 6)).toEqual([
      'C:\\Tools\\claude.exe',
      'C:\\Tools\\claude.com',
      'D:\\bin\\claude.exe',
      'D:\\bin\\claude.com',
      'C:\\Users\\a\\.local\\bin\\claude.exe',
      'C:\\Users\\a\\.local\\bin\\claude.com'
    ])
    expect(tried.some(file => file.startsWith('/'))).toBe(false)
  })

  test('Unix tries the bare name in PATH, then its known folders', () => {
    expect(searched(machine('linux', '/a:/b', []), 'claude')).toEqual([
      '/a/claude',
      '/b/claude',
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      '/home/a/.local/bin/claude'
    ])
  })

  test('Windows finds a program in the folder the caller names under home', () => {
    const codex =
      'C:\\Users\\a\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe'
    expect(
      findExecutableIn(
        {
          name: 'codex',
          homeFolders: ['AppData/Local/Programs/OpenAI/Codex/bin']
        },
        machine('windows', 'C:\\x', [codex])
      )
    ).toBe(codex)
  })

  test('Windows refuses a lone command script with the reason', () => {
    expect(() =>
      findExecutableIn(
        { name: 'claude' },
        machine('windows', 'C:\\x', ['C:\\x\\claude.cmd'])
      )
    ).toThrow(
      "Found C:\\x\\claude.cmd, a command script Hyper can't run; install the vendor's native program."
    )
    expect(
      findExecutableIn(
        { name: 'claude' },
        machine('windows', 'C:\\x;C:\\y', [
          'C:\\x\\claude.cmd',
          'C:\\y\\claude.exe'
        ])
      )
    ).toBe('C:\\y\\claude.exe')
  })

  test('Windows explicit paths: extension appended, scripts refused', () => {
    const host = machine('windows', '', ['C:\\v\\agy.exe', 'C:\\v\\agy.cmd'])
    expect(
      findExecutableIn({ name: 'agy', explicitPath: 'C:\\v\\agy' }, host)
    ).toBe('C:\\v\\agy.exe')
    expect(() =>
      findExecutableIn({ name: 'agy', explicitPath: 'C:\\v\\agy.cmd' }, host)
    ).toThrow('a command script Hyper can')
  })
})
