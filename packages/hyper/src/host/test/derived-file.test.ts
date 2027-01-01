import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, expect, onTestFinished, test } from 'vitest'
import { bootId, prepareBootId } from '../../platform/boot-id.js'
import {
  type DerivedFile,
  DerivedFilePending,
  derivedFileName,
  openDerivedFile as openReady,
  prepareDerivedFile,
  savedCopyInterval,
  savedCopyName
} from '../derived-file.js'
import { UnreadableMessageTail } from '../message-tail-release.js'

// Most tests save copies back to back; the interval has a test of its own.
beforeEach(() => {
  savedCopyInterval.ms = 0
})

const folder = () => {
  const directory = mkdtempSync(join(tmpdir(), 'derived-file-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'session.sqlite'), '')
  return { directory, path: join(directory, derivedFileName) }
}
const open = async (directory: string): Promise<DerivedFile> => {
  await prepareDerivedFile(directory, 1_000)
  return openReady(directory, 1_000)!
}
const use = async <T>(
  directory: string,
  work: (db: DatabaseSync) => T
): Promise<T> => {
  const file = await open(directory)
  try {
    return work(file.db)
  } finally {
    file.close()
  }
}
const mark = (directory: string) =>
  use(directory, db =>
    db.exec("INSERT INTO message_tail_open VALUES (1, 'kept', x'00')")
  )
const kept = (directory: string): Promise<boolean> =>
  use(
    directory,
    db => db.prepare('SELECT 1 FROM message_tail_open').get() !== undefined
  )

const damageMetBy = (db: DatabaseSync): unknown => {
  try {
    db.prepare('SELECT sum(length(value)) FROM message_tail_checkpoint').get()
  } catch (error) {
    return error
  }
  throw new Error('No damage was met.')
}

test('the boot ID stays the same however it is read', async () => {
  await prepareBootId()
  expect(bootId()).toMatch(/^[0-9a-f-]{36}$/)
  expect(bootId()).toBe(bootId())
})

test('a derived file is kept between opens and never synced', async () => {
  const { directory } = folder()
  await mark(directory)
  expect(await kept(directory)).toBe(true)
  expect(
    await use(
      directory,
      db => db.prepare('PRAGMA synchronous').get()?.['synchronous']
    )
  ).toBe(0)
})

test.each([
  {
    change: 'another boot',
    apply: ({ path }: ReturnType<typeof folder>) => {
      const db = new DatabaseSync(path)
      db.exec("UPDATE derived_mark SET boot = 'another'")
      db.close()
    }
  },
  {
    change: 'another format',
    apply: ({ path }: ReturnType<typeof folder>) => {
      const db = new DatabaseSync(path)
      db.exec('UPDATE derived_mark SET format = 99')
      db.close()
    }
  },
  {
    change: 'a copied file',
    apply: ({ path }: ReturnType<typeof folder>) => {
      copyFileSync(path, `${path}.copy`)
      renameSync(`${path}.copy`, path)
    }
  },
  {
    change: 'a restored session store',
    apply: ({ directory }: ReturnType<typeof folder>) => {
      const store = join(directory, 'session.sqlite')
      copyFileSync(store, `${store}.copy`)
      renameSync(`${store}.copy`, store)
    }
  },
  {
    change: 'a file that was cut short',
    apply: ({ path }: ReturnType<typeof folder>) => truncateSync(path, 5_000)
  },
  {
    change: 'a file that is no database',
    apply: ({ path }: ReturnType<typeof folder>) =>
      writeFileSync(path, 'x'.repeat(8_192))
  }
])('$change starts a new derived file', async ({ apply }) => {
  const target = folder()
  await mark(target.directory)
  apply(target)
  expect(await kept(target.directory)).toBe(false)
  await mark(target.directory)
  expect(await kept(target.directory)).toBe(true)
})

test('a journal left by the discarded file cannot reach the new one', async () => {
  const { directory, path } = folder()
  await use(directory, db => {
    db.exec('CREATE TABLE filler (id INTEGER PRIMARY KEY, value BLOB)')
    db.exec('PRAGMA cache_size = 5; BEGIN')
    for (let id = 0; id < 200; id++)
      db.prepare('INSERT INTO filler VALUES (?, zeroblob(3000))').run(id)
    db.exec('COMMIT; BEGIN; UPDATE filler SET value = zeroblob(3001)')
    copyFileSync(`${path}-journal`, `${path}-hot`)
    db.exec('ROLLBACK')
  })
  // A crash between the two removals leaves the journal alone.
  rmSync(path)
  renameSync(`${path}-hot`, `${path}-journal`)
  await mark(directory)
  expect(await kept(directory)).toBe(true)
  expect(
    await use(directory, db => db.prepare('PRAGMA integrity_check').get())
  ).toEqual({ integrity_check: 'ok' })
})

test('a file another connection has locked is kept', async () => {
  const { directory, path } = folder()
  await mark(directory)
  const holder = new DatabaseSync(path)
  holder.exec('BEGIN EXCLUSIVE')
  expect(() => openReady(directory, 20)).toThrow('locked')
  holder.exec('ROLLBACK')
  holder.close()
  expect(await kept(directory)).toBe(true)
})

test('damage met while reading drops the file once its last reader closes', async () => {
  const { directory, path } = folder()
  await use(directory, db => {
    db.exec('BEGIN')
    for (let cursor = 1; cursor < 200; cursor++)
      db.prepare(
        'INSERT INTO message_tail_checkpoint VALUES (?, ?, zeroblob(3000))'
      ).run(cursor, cursor)
    db.exec('COMMIT')
  })
  const bytes = readFileSync(path)
  bytes.fill(0xff, 40_960, 400_000)
  writeFileSync(path, bytes)
  const reader = await open(directory)
  const other = await open(directory)
  const failed = reader.failure(damageMetBy(reader.db))
  expect(failed).toBeInstanceOf(UnreadableMessageTail)
  // Nothing opens the file until it has been checked and replaced.
  expect(openReady(directory, 1_000)).toBeUndefined()
  reader.close()
  await expect(prepareDerivedFile(directory, 1_000)).rejects.toThrow(
    DerivedFilePending
  )
  other.close()
  expect(
    await use(directory, db =>
      db.prepare('SELECT count(*) AS total FROM message_tail_checkpoint').get()
    )
  ).toEqual({ total: 0 })
  expect(existsSync(path)).toBe(true)
})

test('damage that lies elsewhere leaves the file as it is', async () => {
  const { directory } = folder()
  await mark(directory)
  const file = await open(directory)
  onTestFinished(() => file.close())
  const damage = Object.assign(new Error('database disk image is malformed'), {
    errcode: 11
  })
  expect(file.failure(damage)).toBeInstanceOf(UnreadableMessageTail)
  expect(openReady(directory, 1_000)).toBeUndefined()
  // The check needs no reader to close.
  await prepareDerivedFile(directory, 1_000)
  expect(await kept(directory)).toBe(true)
  const other = new Error('no')
  expect(file.failure(other)).toBe(other)
})

test('opening never copies or removes: a file to replace stays closed', async () => {
  const { directory, path } = folder()
  await mark(directory)
  await save(directory, 'a', 5_000)
  restart(path)
  const before = readFileSync(path)
  expect(openReady(directory, 1_000)).toBeUndefined()
  const work = prepareDerivedFile(directory, 1_000)
  expect(prepareDerivedFile(directory, 1_000)).toBe(work)
  expect(openReady(directory, 1_000)).toBeUndefined()
  expect(readFileSync(path)).toEqual(before)
  await work
  expect(prepareDerivedFile(directory, 1_000)).toBeUndefined()
  expect(await kept(directory)).toBe(true)
})

const save = async (directory: string, index: string, through: number) => {
  const file = await open(directory)
  try {
    const saving = file.saveCopy(index, through)
    await saving
    return saving !== undefined
  } finally {
    file.close()
  }
}
const restart = (path: string) => {
  const db = new DatabaseSync(path)
  db.exec("UPDATE derived_mark SET boot = 'another'")
  db.close()
}

test('a copy is saved only for a new index or after more than 1,024 rows', async () => {
  const { directory } = folder()
  expect(await save(directory, 'a', 1_024)).toBe(false)
  expect(existsSync(join(directory, savedCopyName))).toBe(false)
  expect(await save(directory, 'a', 1_025)).toBe(true)
  expect(await save(directory, 'a', 2_049)).toBe(false)
  expect(await save(directory, 'a', 2_050)).toBe(true)
  expect(await save(directory, 'b', 2_050)).toBe(true)
  expect(await save(directory, 'b', 2_050)).toBe(false)
  expect(existsSync(join(directory, `${savedCopyName}.tmp`))).toBe(false)
})

test('a busy session saves at most one copy per interval, except for a new index', async () => {
  const { directory } = folder()
  savedCopyInterval.ms = 60_000
  expect(await save(directory, 'a', 1_025)).toBe(true)
  expect(await save(directory, 'a', 5_000)).toBe(false)
  expect(await save(directory, 'b', 5_000)).toBe(true)
  savedCopyInterval.ms = 0
  expect(await save(directory, 'b', 6_100)).toBe(true)
})

test('a copy that fails is tried again without waiting for the interval', async () => {
  const { directory } = folder()
  savedCopyInterval.ms = 200
  expect(await save(directory, 'a', 1_025)).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 250))
  // A folder where the temporary copy goes makes the next save fail.
  const blocker = join(directory, `${savedCopyName}.tmp`)
  mkdirSync(join(blocker, 'inside'), { recursive: true })
  await expect(save(directory, 'a', 3_000)).rejects.toThrow()
  rmSync(blocker, { recursive: true })
  // Still inside the interval since the failed try, but not since the last copy.
  expect(await save(directory, 'a', 3_000)).toBe(true)
})

test('after another boot the file starts from its saved copy, every time', async () => {
  const { directory, path } = folder()
  await mark(directory)
  await save(directory, 'a', 5_000)
  for (let boot = 0; boot < 2; boot++) {
    await use(directory, db => db.exec('DELETE FROM message_tail_open'))
    restart(path)
    expect(await kept(directory)).toBe(true)
  }
  // The new file knows what its copy holds.
  expect(await save(directory, 'a', 5_000)).toBe(false)
})

test.each([
  {
    copy: 'cut short',
    apply: (_: string, saved: string) => truncateSync(saved, 5_000)
  },
  {
    copy: 'no database',
    apply: (_: string, saved: string) => writeFileSync(saved, 'x'.repeat(8_192))
  },
  {
    copy: 'of another format',
    apply: (_: string, saved: string) => {
      const db = new DatabaseSync(saved)
      db.exec('UPDATE derived_mark SET format = 99')
      db.close()
    }
  },
  {
    copy: 'of a session store since replaced',
    apply: (directory: string) => {
      const store = join(directory, 'session.sqlite')
      copyFileSync(store, `${store}.copy`)
      renameSync(`${store}.copy`, store)
    }
  }
])('a saved copy $copy is not used', async ({ apply }) => {
  const { directory, path } = folder()
  await mark(directory)
  await save(directory, 'a', 5_000)
  apply(directory, join(directory, savedCopyName))
  restart(path)
  expect(await kept(directory)).toBe(false)
  await mark(directory)
  expect(await kept(directory)).toBe(true)
  expect(await save(directory, 'a', 5_000)).toBe(true)
})

test('damage that came from the saved copy drops the copy too', async () => {
  const { directory, path } = folder()
  await use(directory, db => {
    db.exec('BEGIN')
    for (let cursor = 1; cursor < 200; cursor++)
      db.prepare(
        'INSERT INTO message_tail_checkpoint VALUES (?, ?, zeroblob(3000))'
      ).run(cursor, cursor)
    db.exec('COMMIT')
  })
  await save(directory, 'a', 5_000)
  const saved = join(directory, savedCopyName)
  const bytes = readFileSync(saved)
  bytes.fill(0xff, 40_960, 400_000)
  writeFileSync(saved, bytes)
  restart(path)
  const sum = 'SELECT sum(length(value)) AS bytes FROM message_tail_checkpoint'
  const file = await open(directory)
  expect(file.failure(damageMetBy(file.db))).toBeInstanceOf(
    UnreadableMessageTail
  )
  file.close()
  expect(await use(directory, db => db.prepare(sum).get())).toEqual({
    bytes: null
  })
  expect(existsSync(saved)).toBe(false)
})

test('a whole file that was suspect and is from another boot is built again', async () => {
  const { directory, path } = folder()
  const file = await open(directory)
  // A damage error marks the file suspect, though the file itself is whole.
  file.failure(
    Object.assign(new Error('database disk image is malformed'), {
      errcode: 11
    })
  )
  file.close()
  restart(path)
  const reports: string[] = []
  await prepareDerivedFile(directory, 1_000, message => reports.push(message))
  const ready = openReady(directory, 1_000)
  expect(ready).toBeDefined()
  ready?.close()
  // The suspect state, which the first reporter hears of, and the rebuild.
  expect(reports).toHaveLength(2)
  expect(reports).toContain(
    'The derived file may be damaged; it is checked before use.'
  )
})

test('a file from another boot is reported when it is built again', async () => {
  const { directory, path } = folder()
  await open(directory).then(file => file.close())
  restart(path)
  const reports: string[] = []
  await prepareDerivedFile(directory, 1_000, message => reports.push(message))
  expect(reports).toEqual([
    "The derived file's mark did not validate for this boot or session; it is built again."
  ])
  const ready = openReady(directory, 1_000)
  expect(ready).toBeDefined()
  ready?.close()
})

test('a reporter that throws cannot stop a file from another boot being built again', async () => {
  const { directory, path } = folder()
  await open(directory).then(file => file.close())
  restart(path)
  await prepareDerivedFile(directory, 1_000, () => {
    throw new Error('observer')
  })
  const ready = openReady(directory, 1_000)
  expect(ready).toBeDefined()
  ready?.close()
})

test('a reporter that throws cannot stop a whole suspect file being checked', async () => {
  const { directory, path } = folder()
  const file = await open(directory)
  file.failure(Object.assign(new Error('malformed'), { errcode: 11 }))
  file.close()
  restart(path)
  await prepareDerivedFile(directory, 1_000, () => {
    throw new Error('observer')
  })
  const ready = openReady(directory, 1_000)
  expect(ready).toBeDefined()
  ready?.close()
})

test('a suspect file is reported once, not on every open', async () => {
  const { directory } = folder()
  await prepareDerivedFile(directory, 1_000)
  const reports: string[] = []
  const report = (message: string) => reports.push(message)
  const file = openReady(directory, 1_000, report)!
  file.failure(Object.assign(new Error('malformed'), { errcode: 11 }))
  file.close()
  for (let i = 0; i < 3; i++)
    expect(openReady(directory, 1_000, report)).toBeUndefined()
  expect(reports).toEqual([
    'The derived file may be damaged; it is checked before use.'
  ])
})

test('a state seen without a reporter is still reported to a later one', async () => {
  // The session store opens without a reporter; the host prepares with one.
  const { directory } = folder()
  await prepareDerivedFile(directory, 1_000)
  const file = openReady(directory, 1_000)!
  file.failure(Object.assign(new Error('malformed'), { errcode: 11 }))
  file.close()
  const reports: string[] = []
  await prepareDerivedFile(directory, 1_000, message => reports.push(message))
  expect(reports).toContain(
    'The derived file may be damaged; it is checked before use.'
  )
  const ready = openReady(directory, 1_000)
  expect(ready).toBeDefined()
  ready?.close()
})
