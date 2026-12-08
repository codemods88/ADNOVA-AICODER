import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../server/src/db'
import { WorkspaceManager } from '../server/src/workspace'
import { assertNotLastAdmin, deleteUserAccount } from '../server/src/admin'

let dataDir = ''
let db: Db
let workspaces: WorkspaceManager

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'adnova-admin-'))
  db = new Db(join(dataDir, 'adnova.sqlite'))
  workspaces = new WorkspaceManager(dataDir)
})

afterAll(async () => {
  db.close()
  await rm(dataDir, { recursive: true, force: true })
})

function addUser(id: string, email: string, role: 'admin' | 'user' = 'user'): void {
  db.run(
    `INSERT INTO users (id, email, name, password_hash, role, plan, created_at)
     VALUES (?, ?, ?, 'hash', ?, 'free', ?)`,
    id,
    email,
    id,
    role,
    Date.now(),
  )
}

function addProject(id: string, ownerId: string): void {
  db.run(
    `INSERT INTO projects (id, owner_id, name, description, template, created_at, updated_at)
     VALUES (?, ?, ?, '', 'empty', ?, ?)`,
    id,
    ownerId,
    id,
    Date.now(),
    Date.now(),
  )
}

function addRun(id: string, projectId: string, userId: string, finishedAt: number | null): void {
  db.run(
    `INSERT INTO agent_runs (id, project_id, user_id, task, model, status, created_at, finished_at)
     VALUES (?, ?, ?, 'task', 'mock', ?, ?, ?)`,
    id,
    projectId,
    userId,
    finishedAt ? 'success' : 'running',
    Date.now(),
    finishedAt,
  )
  db.run(
    'INSERT INTO agent_events (run_id, type, payload_json, at) VALUES (?, ?, ?, ?)',
    id,
    'run_started',
    '{}',
    Date.now(),
  )
}

function count(sql: string, ...params: unknown[]): number {
  return Number(db.get<{ n: number }>(sql, ...params)?.n ?? 0)
}

describe('deleting a user', () => {
  test('removes their projects and moves workspace files to trash', async () => {
    addUser('usr_delete', 'delete@example.com')
    addProject('prj_delete01', 'usr_delete')
    addRun('arun_delete_done', 'prj_delete01', 'usr_delete', Date.now())
    addRun('arun_delete_live', 'prj_delete01', 'usr_delete', null)

    const workspace = workspaces.rootFor('prj_delete01')
    await workspaces.ensureWorkspace('prj_delete01', 'empty')
    await writeFile(join(workspace.root, 'notes.txt'), 'keep this file\n')

    db.run(
      'INSERT INTO auth_sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      'sess_delete',
      'usr_delete',
      Date.now(),
      Date.now() + 60_000,
    )
    db.run(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at)
       VALUES (?, ?, 'CLI', 'hash', 'adnova_abc', ?)`,
      'tok_delete',
      'usr_delete',
      Date.now(),
    )

    const stopped: string[] = []
    const result = await deleteUserAccount(
      {
        db,
        cancelRun: () => undefined,
        stopPreview: async (projectId) => {
          stopped.push(projectId)
        },
        trashWorkspace: (projectId) => workspaces.trash(projectId),
      },
      'usr_delete',
    )

    expect(result.projects).toBe(1)
    expect(stopped).toEqual(['prj_delete01'])
    expect(db.get('SELECT id FROM users WHERE id = ?', 'usr_delete')).toBeNull()
    expect(count('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?', 'usr_delete')).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM agent_runs WHERE user_id = ?", 'usr_delete')).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM agent_events")).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', 'usr_delete')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', 'usr_delete')).toBe(0)

    // The workspace is soft-deleted: gone from its place, present in trash.
    expect(existsSync(workspace.root)).toBe(false)
    const trashed = (await readdir(join(dataDir, 'trash'))).filter((name) =>
      name.startsWith('prj_delete01-'),
    )
    expect(trashed).toHaveLength(1)
    expect(existsSync(join(dataDir, 'trash', trashed[0]!, 'notes.txt'))).toBe(true)
  })

  test('cancels unfinished agent runs and leaves finished ones alone', async () => {
    addUser('usr_runs', 'runs@example.com')
    addUser('usr_other', 'other@example.com')
    addProject('prj_runs01', 'usr_runs')
    addProject('prj_other01', 'usr_other')
    addRun('arun_finished', 'prj_runs01', 'usr_runs', Date.now())
    addRun('arun_running', 'prj_runs01', 'usr_runs', null)
    addRun('arun_foreign', 'prj_other01', 'usr_other', null)

    const cancelled: string[] = []
    const result = await deleteUserAccount(
      {
        db,
        cancelRun: (runId) => {
          cancelled.push(runId)
        },
        stopPreview: async () => undefined,
        trashWorkspace: async () => undefined,
      },
      'usr_runs',
    )

    expect(result.cancelledRuns).toBe(1)
    expect(cancelled).toEqual(['arun_running'])
    // Another user's unfinished run is untouched.
    expect(count("SELECT COUNT(*) AS n FROM agent_runs WHERE id = 'arun_foreign'")).toBe(1)
    expect(db.get<{ id: string }>('SELECT id FROM users WHERE id = ?', 'usr_other')).not.toBeNull()
  })
})

describe('the last administrator', () => {
  test('can be neither deleted nor demoted', () => {
    addUser('usr_admin', 'admin@example.com', 'admin')
    addUser('usr_member', 'member@example.com', 'user')

    expect(() => assertNotLastAdmin(db, 'usr_admin')).toThrow(
      'At least one administrator must remain',
    )
    // Non-admins are never blocked by this guard.
    expect(() => assertNotLastAdmin(db, 'usr_member')).not.toThrow()
  })

  test('can be removed once a second administrator exists', () => {
    db.run("UPDATE users SET role = 'admin' WHERE id = 'usr_member'")
    expect(() => assertNotLastAdmin(db, 'usr_admin')).not.toThrow()
    expect(() => assertNotLastAdmin(db, 'usr_member')).not.toThrow()
  })
})
