import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SecretBox, redactSecrets } from '@adnova/core'
import { Db } from '../server/src/db'
import { ProjectSecrets, validateSecretName } from '../server/src/project-secrets'
import { WorkspaceManager } from '../server/src/workspace'

let dir = ''
let db: Db
let secrets: ProjectSecrets

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'adnova-secrets-'))
  db = new Db(join(dir, 'test.db'))
  const box = new SecretBox('test-secret-key-that-is-long-enough', join(dir, 'secret.key'))
  secrets = new ProjectSecrets(db, box)
  db.run(
    "INSERT INTO users (id, email, password_hash, role, created_at) VALUES ('u1', 'a@b.co', 'hash', 'user', ?)",
    Date.now(),
  )
  db.run(
    "INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES ('prj_test', 'u1', 'Test', ?, ?)",
    Date.now(),
    Date.now(),
  )
})

afterAll(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

describe('project secrets store', () => {
  test('encrypts values, returns names only, and redacts them', () => {
    const saved = secrets.set('prj_test', 'API_TOKEN', 'sk_live_1234567890abcdef')
    expect(saved.name).toBe('API_TOKEN')

    const row = db.get<{ value_enc: string }>(
      'SELECT value_enc FROM project_secrets WHERE project_id = ? AND name = ?',
      'prj_test',
      'API_TOKEN',
    )
    expect(row?.value_enc).toBeTruthy()
    expect(row!.value_enc).not.toContain('sk_live_1234567890abcdef')

    expect(secrets.values('prj_test')).toEqual({ API_TOKEN: 'sk_live_1234567890abcdef' })
    const list = secrets.list('prj_test')
    expect(list.map((secret) => secret.name)).toEqual(['API_TOKEN'])
    expect(JSON.stringify(list)).not.toContain('sk_live')

    expect(secrets.redact('prj_test', 'using sk_live_1234567890abcdef now')).toBe('using *** now')
  })

  test('replaces an existing value, deletes it, and validates names', () => {
    secrets.set('prj_test', 'API_TOKEN', 'second-value-9876')
    expect(secrets.values('prj_test').API_TOKEN).toBe('second-value-9876')

    expect(secrets.remove('prj_test', 'API_TOKEN')).toBe(true)
    expect(secrets.remove('prj_test', 'API_TOKEN')).toBe(false)
    expect(secrets.values('prj_test')).toEqual({})

    expect(() => validateSecretName('lower_case')).toThrow()
    expect(() => validateSecretName('1STARTS_WITH_DIGIT')).toThrow()
    expect(() => validateSecretName('ADNOVA_SECRET_KEY')).toThrow('reserved')
    expect(() => secrets.set('prj_test', 'OK_NAME', '')).toThrow('must not be empty')
  })
})

describe('secret injection', () => {
  test('commands receive project secrets and their output is masked', async () => {
    const manager = new WorkspaceManager(join(dir, 'data'), {
      sandboxMode: 'local',
      secrets: (projectId): Record<string, string> =>
        projectId === 'prj_env' ? { DEMO_TOKEN: 'demo-token-abcdef' } : {},
    })
    await manager.ensureWorkspace('prj_env')
    const result = await manager.runCommand(
      'prj_env',
      'echo "token=$DEMO_TOKEN"; echo "err=$DEMO_TOKEN" >&2',
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('token=***')
    expect(result.stderr.trim()).toBe('err=***')
    expect(result.stdout + result.stderr).not.toContain('demo-token-abcdef')
  })

  test('a project without secrets gets none', async () => {
    const manager = new WorkspaceManager(join(dir, 'data'), {
      sandboxMode: 'local',
      secrets: () => ({}),
    })
    await manager.ensureWorkspace('prj_plain')
    const result = await manager.runCommand('prj_plain', 'echo "token=${DEMO_TOKEN:-missing}"')
    expect(result.stdout.trim()).toBe('token=missing')
  })
})

describe('redactSecrets', () => {
  test('masks every known value and ignores very short ones', () => {
    expect(redactSecrets('a=one-secret b=two-secret', ['one-secret', 'two-secret'])).toBe('a=*** b=***')
    expect(redactSecrets('plain text', ['abc'])).toBe('plain text')
  })
})
