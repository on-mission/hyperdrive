import {
  copyFileSync,
  existsSync,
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
import { expect, onTestFinished, test } from 'vitest'
import { bootId, prepareBootId } from '../../platform/boot-id.js'
import {
  derivedFileName,
  openDerivedFile,
  savedCopyName
} from '../derived-file.js'
import { UnreadableMessageTail } from '../message-tail-release.js'

const folder = () => {
  const directory = mkdtempSync(join(tmpdir(), 'derived-file-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'session.sqlite'), '')
  return { directory, path: join(directory, derivedFileName) }
}
const use = <T>(directory: string, work: (db: DatabaseSync) => T): T => {
  const file = openDerivedFile(directory, 1_000)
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
const kept = (directory: string): boolean =>
  use(
    directory,
    db => db.prepare('SELECT 1 FROM message_tail_open').get() !== undefined
  )

test('the boot ID stays the same however it is read', async () => {
  await prepareBootId()
  expect(bootId()).toMatch(/^[0-9a-f-]{36}$/)
  expect(bootId()).toBe(bootId())
})

test('a derived file is kept between opens and never synced', () => {
  const { directory } = folder()
  mark(directory)
  expect(kept(directory)).toBe(true)
  expect(
    use(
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
])('$change starts a new derived file', ({ apply }) => {
  const target = folder()
  mark(target.directory)
  apply(target)
  expect(kept(target.directory)).toBe(false)
  mark(target.directory)
  expect(kept(target.directory)).toBe(true)
})

test('a journal left by the discarded file cannot reach the new one', () => {
  const { directory, path } = folder()
  use(directory, db => {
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
  mark(directory)
  expect(kept(directory)).toBe(true)
  expect(
    use(directory, db => db.prepare('PRAGMA integrity_check').get())
  ).toEqual({ integrity_check: 'ok' })
})

test('a file another connection has locked is kept', () => {
  const { directory, path } = folder()
  mark(directory)
  const holder = new DatabaseSync(path)
  holder.exec('BEGIN EXCLUSIVE')
  expect(() => openDerivedFile(directory, 20)).toThrow('locked')
  holder.exec('ROLLBACK')
  holder.close()
  expect(kept(directory)).toBe(true)
})

test('damage met while reading drops the file once its last reader closes', () => {
  const { directory, path } = folder()
  use(directory, db => {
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
  const reader = openDerivedFile(directory, 1_000)
  const other = openDerivedFile(directory, 1_000)
  let met: unknown
  try {
    reader.db
      .prepare('SELECT sum(length(value)) FROM message_tail_checkpoint')
      .get()
  } catch (error) {
    met = error
  }
  expect(met).toBeDefined()
  expect(reader.failure(met)).toBeInstanceOf(UnreadableMessageTail)
  reader.close()
  expect(() => openDerivedFile(directory, 1_000)).toThrow(UnreadableMessageTail)
  other.close()
  expect(
    use(directory, db =>
      db.prepare('SELECT count(*) AS total FROM message_tail_checkpoint').get()
    )
  ).toEqual({ total: 0 })
  expect(existsSync(path)).toBe(true)
})

test("an error that is not this file's damage is passed on", () => {
  const { directory } = folder()
  const file = openDerivedFile(directory, 1_000)
  onTestFinished(() => file.close())
  const damage = Object.assign(new Error('database disk image is malformed'), {
    errcode: 11
  })
  expect(file.failure(damage)).toBe(damage)
  const other = new Error('no')
  expect(file.failure(other)).toBe(other)
})

const save = async (directory: string, index: string, through: number) => {
  const file = openDerivedFile(directory, 1_000)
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

test('after another boot the file starts from its saved copy, every time', async () => {
  const { directory, path } = folder()
  mark(directory)
  await save(directory, 'a', 5_000)
  for (let boot = 0; boot < 2; boot++) {
    use(directory, db => db.exec('DELETE FROM message_tail_open'))
    restart(path)
    expect(kept(directory)).toBe(true)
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
  mark(directory)
  await save(directory, 'a', 5_000)
  apply(directory, join(directory, savedCopyName))
  restart(path)
  expect(kept(directory)).toBe(false)
  mark(directory)
  expect(kept(directory)).toBe(true)
  expect(await save(directory, 'a', 5_000)).toBe(true)
})

test('damage that came from the saved copy drops the copy too', async () => {
  const { directory, path } = folder()
  use(directory, db => {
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
  const file = openDerivedFile(directory, 1_000)
  let met: unknown
  try {
    file.db.prepare(sum).get()
  } catch (error) {
    met = error
  }
  expect(file.failure(met)).toBeInstanceOf(UnreadableMessageTail)
  file.close()
  expect(use(directory, db => db.prepare(sum).get())).toEqual({ bytes: null })
  expect(existsSync(saved)).toBe(false)
})
