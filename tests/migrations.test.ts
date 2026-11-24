import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database as SqliteDatabase } from 'bun:sqlite'
import { Db, SCHEMA_VERSION, runMigrations, type Migration } from '../server/src/db'

let dir = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'adnova-migrations-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function version(db: Db): number {
  const row = db.raw.query('PRAGMA user_version').get() as { user_version: number }
  return Number(row.user_version)
}

describe('schema migrations', () => {
  test('a fresh database is created at the current schema version', () => {
    const db = new Db(join(dir, 'fresh.db'))
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(1)
      expect(version(db)).toBe(SCHEMA_VERSION)
      expect(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")).not.toBeNull()
    } finally {
      db.close()
    }
  })

  test('an existing database is upgraded and stays migrated on reopen', () => {
    const path = join(dir, 'legacy.db')
    // A pre-migration install: schema objects exist but user_version is 0.
    const legacy = new SqliteDatabase(path, { create: true })
    legacy.exec('CREATE TABLE things (id TEXT PRIMARY KEY);')
    legacy.close()

    const first = new Db(path)
    try {
      expect(version(first)).toBe(SCHEMA_VERSION)
      expect(first.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")).not.toBeNull()
    } finally {
      first.close()
    }

    const second = new Db(path)
    try {
      expect(version(second)).toBe(SCHEMA_VERSION)
    } finally {
      second.close()
    }
  })

  test('only pending migrations run, in order', () => {
    const db = new Db(join(dir, 'ordered.db'))
    const applied: number[] = []
    const migrations: Migration[] = [
      { version: 2, name: 'add colour', up: () => applied.push(2) },
      { version: 1, name: 'create widgets', up: () => applied.push(1) },
    ]
    try {
      // Pretend nothing has run yet, then hand the runner an out-of-order list.
      db.exec('PRAGMA user_version = 0')
      expect(runMigrations(db, [migrations[1]!, migrations[0]!])).toBe(2)
      expect(applied).toEqual([1, 2])
      expect(version(db)).toBe(2)

      // A second run applies nothing.
      expect(runMigrations(db, migrations)).toBe(2)
      expect(applied).toEqual([1, 2])
    } finally {
      db.close()
    }
  })
})
