import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../server/src/db'
import { insertArtifact, projectDataContext, readProjectData } from '../server/src/artifacts'

/**
 * End-to-end API test: starts the real server (real SQLite, real workspaces,
 * real git, real preview proxy) and drives it over HTTP the way the web client
 * does. The model provider is the deterministic mock so no API keys are needed.
 */

const PORT = 4400 + Math.floor(Math.random() * 400)
const BASE = `http://127.0.0.1:${PORT}`
let dataDir = ''
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let serverLog = ''
let githubServer: ReturnType<typeof Bun.serve> | null = null

class Client {
  cookies = new Map<string, string>()
  csrf = ''

  async request(path: string, options: { method?: string; body?: unknown; token?: string; omitCsrf?: boolean } = {}) {
    const method = options.method ?? 'GET'
    const headers: Record<string, string> = { origin: BASE, accept: 'application/json' }
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookieHeader) headers.cookie = cookieHeader
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (method !== 'GET' && !options.omitCsrf && this.csrf) headers['x-adnova-csrf'] = this.csrf
    if (options.token) headers.authorization = `Bearer ${options.token}`
    const response = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';')
      const [name, value] = pair.split('=')
      if (name && value !== undefined) this.cookies.set(name.trim(), value.trim())
    }
    const text = await response.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = text
    }
    return { status: response.status, body: json, headers: response.headers }
  }

  async bootstrap() {
    const csrfResponse = await this.request('/api/auth/csrf')
    this.csrf = csrfResponse.body.csrfToken
    return this
  }
}

beforeAll(async () => {
  // Stand-in for api.github.com so no test touches the network.
  githubServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/v1/models') {
        return req.headers.get('authorization') === 'Bearer sk-provider-test'
          ? Response.json({ data: [{ id: 'imported-model-a' }, { id: 'imported-model-b' }] })
          : new Response('invalid api key', { status: 401 })
      }
      if (url.pathname === '/user') {
        return req.headers.get('authorization') === 'Bearer ghp_testtoken1234567890'
          ? Response.json({ login: 'octocat' })
          : new Response('bad credentials', { status: 401 })
      }
      return new Response('not found', { status: 404 })
    },
  })
  dataDir = await mkdtemp(join(tmpdir(), 'adnova-api-'))
  serverProc = Bun.spawn([process.execPath, 'server/src/index.ts'], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      ADNOVA_DATA_DIR: dataDir,
      ADNOVA_MOCK_PROVIDER: '1',
      ADNOVA_ALLOW_REGISTRATION: '1',
      ADNOVA_PUBLIC_URL: BASE,
      ADNOVA_ADMIN_EMAIL: 'root@adnova.test',
      ADNOVA_ADMIN_PASSWORD: 'rootpassword123',
      ADNOVA_SESSION_TTL_HOURS: '2',
      ADNOVA_GITHUB_API_BASE: `http://127.0.0.1:${githubServer.port}`,
      NODE_ENV: 'test',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  void (async () => {
    if (!serverProc) return
    const reader = serverProc.stdout.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      serverLog += decoder.decode(value, { stream: true })
    }
  })()
  void (async () => {
    if (!serverProc) return
    const reader = serverProc.stderr.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      serverLog += decoder.decode(value, { stream: true })
    }
  })()

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`)
      if (res.ok) return
    } catch {
      /* not up yet */
    }
    await Bun.sleep(250)
  }
  throw new Error(`Server did not start.\n${serverLog}`)
}, 40_000)

afterAll(async () => {
  githubServer?.stop(true)
  serverProc?.kill('SIGTERM')
  await Bun.sleep(300)
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
})

describe('authentication', () => {
  test('rejects unauthenticated API access', async () => {
    const client = new Client()
    const response = await client.request('/api/projects')
    expect(response.status).toBe(401)
  })

  test('requires a CSRF token for cookie-authenticated mutations', async () => {
    const client = await new Client().bootstrap()
    const response = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'no-csrf@example.com', password: 'password1234' },
      omitCsrf: true,
    })
    expect(response.status).toBe(403)
    expect(String(response.body.error)).toContain('CSRF')
  })

  test('rejects weak passwords and invalid emails', async () => {
    const client = await new Client().bootstrap()
    const weak = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'a@b.co', password: 'short' },
    })
    expect(weak.status).toBe(400)
    const badEmail = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'not-an-email', password: 'password1234' },
    })
    expect(badEmail.status).toBe(400)
  })

  test('registers, signs in and returns the current user', async () => {
    const client = await new Client().bootstrap()
    const created = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234', name: 'Alice' },
    })
    expect(created.status).toBe(201)
    expect(created.body.user.email).toBe('alice@example.com')

    const me = await client.request('/api/auth/me')
    expect(me.status).toBe(200)
    expect(me.body.user.name).toBe('Alice')
    expect(me.body.models.length).toBeGreaterThan(0)

    const logout = await client.request('/api/auth/logout', { method: 'POST', body: {} })
    expect(logout.status).toBe(200)
    const afterLogout = await client.request('/api/auth/me')
    expect(afterLogout.status).toBe(401)

    const login = await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })
    expect(login.status).toBe(200)

    const wrong = await new Client()
      .bootstrap()
      .then((c) => c.request('/api/auth/login', { method: 'POST', body: { email: 'alice@example.com', password: 'wrongpassword' } }))
    expect(wrong.status).toBe(401)
  })

  test('issues API tokens that authenticate the CLI', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })
    const tokenResponse = await client.request('/api/auth/tokens', {
      method: 'POST',
      body: { name: 'test cli' },
    })
    expect(tokenResponse.status).toBe(201)
    const token = tokenResponse.body.token as string
    expect(token.startsWith('adnova_')).toBe(true)

    const anon = new Client()
    const me = await anon.request('/api/auth/me', { token })
    expect(me.status).toBe(200)
    expect(me.body.user.email).toBe('alice@example.com')
    expect(me.body.auth.viaToken).toBe(true)
  })
})

describe('projects, files and git', () => {
  const client = new Client()
  let projectId = ''

  beforeAll(async () => {
    await client.bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })
  })

  test('creates a project with template files on disk', async () => {
    const response = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Landing page', template: 'static-site', description: 'demo' },
    })
    expect(response.status).toBe(201)
    projectId = response.body.project.id
    expect(projectId.startsWith('prj_')).toBe(true)
    expect(existsSync(join(dataDir, 'workspaces', projectId, 'index.html'))).toBe(true)

    const list = await client.request('/api/projects')
    expect(list.body.projects).toHaveLength(1)
  })

  test('lists and reads files through the API', async () => {
    const listing = await client.request(`/api/projects/${projectId}/files?depth=3`)
    expect(listing.status).toBe(200)
    expect(listing.body.entries.map((e: { path: string }) => e.path)).toContain('index.html')

    const file = await client.request(`/api/projects/${projectId}/file?path=index.html`)
    expect(file.status).toBe(200)
    expect(file.body.content).toContain('It works.')
    expect(typeof file.body.mtime).toBe('number')
  })

  test('saves edits and rejects stale writes', async () => {
    const before = await client.request(`/api/projects/${projectId}/file?path=index.html`)
    const saved = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'index.html', content: '<h1>Updated</h1>', expectedMtime: before.body.mtime },
    })
    expect(saved.status).toBe(200)

    const stale = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'index.html', content: '<h1>Stale</h1>', expectedMtime: 1 },
    })
    expect(stale.status).toBe(409)

    const disk = await readFile(join(dataDir, 'workspaces', projectId, 'index.html'), 'utf8')
    expect(disk).toBe('<h1>Updated</h1>')
  })

  test('creates a new file without replacing an existing path', async () => {
    const original = 'keep this content\n'
    const first = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'existing.txt', content: original },
    })
    expect(first.status).toBe(200)

    const blocked = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'existing.txt', content: '', createOnly: true },
    })
    expect(blocked.status).toBe(409)
    expect(String(blocked.body.error)).toContain('already exists')
    const disk = await readFile(join(dataDir, 'workspaces', projectId, 'existing.txt'), 'utf8')
    expect(disk).toBe(original)

    const created = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'created.txt', content: 'new file\n', createOnly: true },
    })
    expect(created.status).toBe(200)
    expect(await readFile(join(dataDir, 'workspaces', projectId, 'created.txt'), 'utf8')).toBe(
      'new file\n',
    )
  })

  test('uploads files into a project folder', async () => {
    const form = new FormData()
    form.append('path', 'assets')
    form.append('file', new File(['uploaded content\n'], 'uploaded.txt', { type: 'text/plain' }))
    const cookie = [...client.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    const response = await fetch(`${BASE}/api/projects/${projectId}/upload`, {
      method: 'POST',
      headers: { origin: BASE, cookie, 'x-adnova-csrf': client.csrf },
      body: form,
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { path: string }
    expect(body.path).toBe('assets/uploaded.txt')
    expect(await readFile(join(dataDir, 'workspaces', projectId, 'assets', 'uploaded.txt'), 'utf8')).toBe(
      'uploaded content\n',
    )
  })

  test('exports the saved project as a gzip archive', async () => {
    const cookie = [...client.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    const response = await fetch(`${BASE}/api/projects/${projectId}/export`, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/gzip')
    expect(response.headers.get('content-disposition')).toContain('.tar.gz')

    const archive = join(dataDir, 'export-test.tar.gz')
    try {
      await writeFile(archive, Buffer.from(await response.arrayBuffer()))
      const proc = Bun.spawn(['tar', '-tzf', archive], { stdout: 'pipe', stderr: 'pipe' })
      const [listing, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect(exitCode).toBe(0)
      expect(stderr).toBe('')
      expect(listing).toContain('./index.html')
      expect(listing).toContain('./assets/uploaded.txt')
    } finally {
      await rm(archive, { force: true })
    }
  })

  test('rejects path traversal', async () => {
    const escaped = await client.request(`/api/projects/${projectId}/file?path=../../../../etc/passwd`)
    expect(escaped.status).toBe(400)
    expect(String(escaped.body.error)).toContain('escapes the workspace')

    const write = await client.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: '../../escape.txt', content: 'nope' },
    })
    expect(write.status).toBe(400)
  })

  test('reports git status and commits', async () => {
    const status = await client.request(`/api/projects/${projectId}/git/status`)
    expect(status.status).toBe(200)
    expect(status.body.isRepo).toBe(true)
    expect(status.body.branch).toBe('main')
    expect(status.body.changes.length).toBeGreaterThan(0)

    const commit = await client.request(`/api/projects/${projectId}/git/commit`, {
      method: 'POST',
      body: { message: 'Update landing page' },
    })
    expect(commit.status).toBe(200)

    const log = await client.request(`/api/projects/${projectId}/git/log`)
    expect(log.body.commits[0].subject).toContain('Update landing page')
  })

  test('streams an agent run to completion with the mock model', async () => {
    const started = await client.request(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      body: { message: 'Create a page that says hi' },
    })
    expect(started.status).toBe(202)
    const runId = started.body.runId as string

    const deadline = Date.now() + 15_000
    let run: any = null
    while (Date.now() < deadline) {
      const response = await client.request(`/api/runs/${runId}`)
      expect(response.status).toBe(200)
      run = response.body.run
      if (['success', 'failed', 'cancelled'].includes(run.status)) break
      await Bun.sleep(150)
    }
    expect(run).not.toBeNull()
    expect(run.status).toBe('success')
    const events = (await client.request(`/api/runs/${runId}`)).body.events as Array<{ type: string }>
    expect(events.some((event) => event.type === 'run_started')).toBe(true)
    expect(events.some((event) => event.type === 'run_finished')).toBe(true)

    const messages = await client.request(`/api/projects/${projectId}/messages`)
    expect(messages.body.messages.some((m: { role: string }) => m.role === 'user')).toBe(true)
    expect(messages.body.messages.some((m: { role: string }) => m.role === 'assistant')).toBe(true)

    // The finished run is written to the workspace memory so the next run
    // knows what was done and what still needs doing.
    const memoryPath = join(dataDir, '.adnova', 'memory', projectId, 'AGENT_MEMORY.md')
    const memoryDeadline = Date.now() + 5_000
    while (!existsSync(memoryPath) && Date.now() < memoryDeadline) await Bun.sleep(50)
    const memoryText = await readFile(memoryPath, 'utf8')
    expect(memoryText).toContain('## Done')
    expect(memoryText).toContain('## Next')
    expect(memoryText).toContain('## Run log')
    expect(memoryText).toContain('success')
  }, 20_000)

  test('starts a real preview server and proxies it', async () => {
    const started = await client.request(`/api/projects/${projectId}/preview/start`, {
      method: 'POST',
      body: {},
    })
    expect([200, 502]).toContain(started.status)
    expect(started.body.preview.status).toBe('running')

    const proxied = await fetch(`${BASE}/api/projects/${projectId}/preview/`, {
      headers: {
        cookie: [...client.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      },
    })
    expect(proxied.status).toBe(200)
    expect(await proxied.text()).toContain('Updated')

    const stopped = await client.request(`/api/projects/${projectId}/preview/stop`, {
      method: 'POST',
      body: {},
    })
    expect(stopped.status).toBe(200)
  }, 30_000)

  test('isolates projects between users', async () => {
    const other = await new Client().bootstrap()
    await other.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'bob@example.com', password: 'password1234', name: 'Bob' },
    })
    const forbidden = await other.request(`/api/projects/${projectId}`)
    expect([403, 404]).toContain(forbidden.status)
    const listing = await other.request('/api/projects')
    expect(listing.body.projects).toHaveLength(0)
  })

  test('records usage for the run owner', async () => {
    const usage = await client.request('/api/usage')
    expect(usage.status).toBe(200)
    expect(usage.body.spendLimitUsd).toBe(0)
    // The mock model is free but still burns tokens; zero-cost runs must appear
    // in usage and run history rather than looking like no work happened.
    expect(usage.body.summary.totalTokens).toBeGreaterThan(0)
    expect(usage.body.summary.runs).toBeGreaterThan(0)
    expect(usage.body.summary.byModel.length).toBeGreaterThan(0)
  })
})

describe('plan limits', () => {
  test('enforces allowed models and the daily token limit per account', async () => {
    // Second connection to the server's SQLite file; plan rows are read per run.
    const db = new Db(join(dataDir, 'adnova.db'))
    const original = db.get<{ daily_token_limit: number; allowed_models_json: string }>(
      "SELECT daily_token_limit, allowed_models_json FROM plans WHERE id = 'free'",
    )!

    const client = await new Client().bootstrap()
    const registered = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'quota-one@example.com', password: 'password1234' },
    })
    expect(registered.status).toBe(201)
    const userId = registered.body.user.id as string
    const project = await client.request('/api/projects', { method: 'POST', body: { name: 'Quota' } })
    const projectId = project.body.project.id as string

    try {
      db.run("UPDATE plans SET allowed_models_json = ? WHERE id = 'free'", JSON.stringify(['mock:*']))
      const models = await client.request('/api/models')
      expect(models.body.models.map((model: { id: string }) => model.id)).toEqual(['mock:mock-coder'])

      const blocked = await client.request(`/api/projects/${projectId}/chat`, {
        method: 'POST',
        body: { message: 'use a paid model', model: 'openai:gpt-4o-mini' },
      })
      expect(blocked.status).toBe(403)
      expect(String(blocked.body.error)).toContain('does not include the model')

      const allowed = await client.request(`/api/projects/${projectId}/chat`, {
        method: 'POST',
        body: { message: 'say hi', model: 'mock:mock-coder' },
      })
      expect(allowed.status).toBe(202)

      // Token limits are no longer enforced — users can always send new messages.
      // Only dollar budgets block runs. Spending tokens does not block runs.
      db.run("UPDATE plans SET daily_token_limit = 100 WHERE id = 'free'")
      db.run(
        `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
         VALUES (?, 'mock:mock-coder', 'mock', 60, 60, 0, ?)`,
        userId,
        Date.now(),
      )
      const stillAllowed = await client.request(`/api/projects/${projectId}/chat`, {
        method: 'POST',
        body: { message: 'again', model: 'mock:mock-coder' },
      })
      expect(stillAllowed.status).toBe(202)

      // The budget is per account: another user is not affected.
      const other = await new Client().bootstrap()
      await other.request('/api/auth/register', {
        method: 'POST',
        body: { email: 'quota-two@example.com', password: 'password1234' },
      })
      const otherProject = await other.request('/api/projects', {
        method: 'POST',
        body: { name: 'Other quota' },
      })
      const otherRun = await other.request(`/api/projects/${otherProject.body.project.id}/chat`, {
        method: 'POST',
        body: { message: 'say hi', model: 'mock:mock-coder' },
      })
      expect(otherRun.status).toBe(202)
    } finally {
      db.run(
        "UPDATE plans SET daily_token_limit = ?, allowed_models_json = ? WHERE id = 'free'",
        original.daily_token_limit,
        original.allowed_models_json,
      )
      db.close()
    }
  }, 20_000)
})

describe('administration', () => {
  test('the environment bootstrap admin can read admin endpoints', async () => {
    const admin = await new Client().bootstrap()
    const login = await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    expect(login.status).toBe(200)
    expect(login.body.user.role).toBe('admin')

    const overview = await admin.request('/api/admin/overview')
    expect(overview.status).toBe(200)
    expect(overview.body.sandboxMode).toBe('local')
    expect(overview.body.adsEnabled).toBe(false)
    expect(Array.isArray(overview.body.usage.topSpenders)).toBe(true)
    expect(Array.isArray(overview.body.usage.recentBlocks)).toBe(true)
    expect(typeof overview.body.usage.blockedLast24h).toBe('number')
    expect(Array.isArray(overview.body.unpricedModels)).toBe(true)

    const provider = await admin.request('/api/providers', {
      method: 'POST',
      body: {
        id: 'priced',
        kind: 'openai',
        label: 'Priced',
        baseUrl: 'https://example.test/v1',
        models: [{ name: 'gpt-x' }],
      },
    })
    expect(provider.status).toBe(200)
    const modelId = 'priced:gpt-x'
    const before = await admin.request('/api/admin/overview')
    expect(
      (before.body.unpricedModels as Array<{ id: string }>).some((model) => model.id === modelId),
    ).toBe(true)

    const priced = await admin.request(`/api/admin/models/${encodeURIComponent(modelId)}/price`, {
      method: 'PUT',
      body: { inputPerMTokens: 1, outputPerMTokens: 2 },
    })
    expect(priced.status).toBe(200)
    const after = await admin.request('/api/admin/overview')
    expect(
      (after.body.unpricedModels as Array<{ id: string }>).some((model) => model.id === modelId),
    ).toBe(false)
    expect((await admin.request('/api/providers/priced', { method: 'DELETE' })).status).toBe(200)

    const campaign = await admin.request('/api/admin/campaigns', {
      method: 'POST',
      body: { name: 'Test', body: 'Ad text', url: 'https://example.com' },
    })
    expect(campaign.status).toBe(403)
  })

  test('an admin can create and remove accounts', async () => {
    const admin = await new Client().bootstrap()
    const login = await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    expect(login.status).toBe(200)

    const created = await admin.request('/api/admin/users', {
      method: 'POST',
      body: { email: 'newbie@example.com', name: 'Newbie', password: 'newpassword123', role: 'user' },
    })
    expect(created.status).toBe(201)
    const createdId = (created.body.user as { id: string }).id

    const listed = await admin.request('/api/admin/users')
    expect((listed.body.users as Array<{ id: string }>).some((u) => u.id === createdId)).toBe(true)

    const budget = await admin.request(`/api/admin/users/${createdId}/budget`, {
      method: 'PUT',
      body: { monthlyLimitUsd: 12.5, reason: 'support test' },
    })
    expect(budget.status).toBe(200)
    expect(budget.body.budget.limitUsd).toBe(12.5)
    expect(budget.body.budget.source).toBe('user')

    const history = await admin.request(`/api/admin/users/${createdId}/budget/history`)
    expect(history.status).toBe(200)
    const change = (history.body.events as Array<Record<string, unknown>>).find(
      (event) => event.kind === 'change' && event.action === 'set_monthly',
    )
    expect(change).toMatchObject({
      before_limit_usd: null,
      after_limit_usd: 12.5,
      actor_email: 'root@adnova.test',
      reason: 'support test',
    })

    const withBudget = await admin.request('/api/admin/users')
    const budgetRow = (
      withBudget.body.users as Array<{ id: string; budget: { limitUsd: number } }>
    ).find((u) => u.id === createdId)
    expect(budgetRow?.budget.limitUsd).toBe(12.5)

    const daily = await admin.request(`/api/admin/users/${createdId}/budget`, {
      method: 'PUT',
      body: { dailyLimitUsd: 1 },
    })
    expect(daily.status).toBe(200)
    expect(daily.body.budget.dailyLimitUsd).toBe(1)
    expect(daily.body.budget.limitUsd).toBe(12.5)

    const reset = await admin.request(`/api/admin/users/${createdId}/budget/reset`, {
      method: 'POST',
      body: {},
    })
    expect(reset.status).toBe(200)
    expect(reset.body.budget.spentUsd).toBe(0)

    const invalid = await admin.request(`/api/admin/users/${createdId}/budget`, {
      method: 'PUT',
      body: { monthlyLimitUsd: -1 },
    })
    expect(invalid.status).toBe(400)

    const audit = await admin.request('/api/admin/audit')
    expect(
      (audit.body.logs as Array<{ action: string }>).some((log) => log.action === 'admin.budget_set'),
    ).toBe(true)

    const self = await admin.request('/api/auth/me')
    const selfDelete = await admin.request(`/api/admin/users/${(self.body.user as { id: string }).id}`, {
      method: 'DELETE',
    })
    expect(selfDelete.status).toBe(400)

    const removed = await admin.request(`/api/admin/users/${createdId}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    const after = await admin.request('/api/admin/users')
    expect((after.body.users as Array<{ id: string }>).some((u) => u.id === createdId)).toBe(false)
  })

  test('the remaining administrator cannot be deleted or demoted over HTTP', async () => {
    const admin = await new Client().bootstrap()
    const login = await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    expect(login.status).toBe(200)
    const me = await admin.request('/api/auth/me')
    const id = (me.body.user as { id: string }).id

    const deleted = await admin.request(`/api/admin/users/${id}`, { method: 'DELETE' })
    expect(deleted.status).toBe(400)
    const demoted = await admin.request(`/api/admin/users/${id}/role`, {
      method: 'POST',
      body: { role: 'user' },
    })
    expect(demoted.status).toBe(400)

    // The administrator still exists and still has admin access.
    expect((await admin.request('/api/admin/overview')).status).toBe(200)
  })

  test('deleting a user removes their project and trashes its workspace', async () => {
    const admin = await new Client().bootstrap()
    await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    const user = await new Client().bootstrap()
    const registered = await user.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'disposable@example.com', password: 'password1234' },
    })
    expect(registered.status).toBe(201)
    const userId = registered.body.user.id as string
    const project = await user.request('/api/projects', {
      method: 'POST',
      body: { name: 'Disposable project' },
    })
    const projectId = project.body.project.id as string
    await user.request(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: { path: 'note.txt', content: 'move me to trash\n' },
    })

    const removed = await admin.request(`/api/admin/users/${userId}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)

    // The project row is gone and the workspace is in the trash directory.
    expect((await admin.request(`/api/projects/${projectId}`)).status).toBe(404)
    const trashed = (await readdir(join(dataDir, 'trash'))).filter((name) =>
      name.startsWith(`${projectId}-`),
    )
    expect(trashed).toHaveLength(1)
    expect(existsSync(join(dataDir, 'trash', trashed[0]!, 'note.txt'))).toBe(true)
  })

  test('reports when a keyed provider leaves paid inference uncapped', async () => {
    const admin = await new Client().bootstrap()
    await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    const before = await admin.request('/api/auth/me')
    expect(before.body.spendLimitUsd).toBe(0)
    expect(before.body.spendUncapped).toBe(false)

    const providerBaseUrl = `http://127.0.0.1:${githubServer!.port}/v1`
    const saved = await admin.request('/api/providers', {
      method: 'POST',
      body: {
        id: 'uncapped-test',
        kind: 'openai',
        label: 'Keyed provider',
        baseUrl: providerBaseUrl,
        apiKey: 'sk-provider-test',
      },
    })
    expect(saved.status).toBe(200)
    expect(
      saved.body.providers
        .find((entry: { id: string }) => entry.id === 'uncapped-test')
        .models.map((model: { name: string }) => model.name),
    ).toEqual(['imported-model-a', 'imported-model-b'])

    const bad = await admin.request('/api/providers', {
      method: 'POST',
      body: { id: 'uncapped-bad', kind: 'openai', label: 'Bad key', baseUrl: providerBaseUrl, apiKey: 'wrong-key' },
    })
    expect(bad.status).toBe(200)

    try {
      const during = await admin.request('/api/auth/me')
      expect(during.body.spendLimitUsd).toBe(0)
      expect(during.body.spendUncapped).toBe(true)
      expect((await admin.request('/api/admin/overview')).body.spendUncapped).toBe(true)

      // The Test button makes a real /models request with the stored key.
      const healthy = await admin.request('/api/providers/uncapped-test/test', { method: 'POST' })
      expect(healthy.status).toBe(200)
      expect(healthy.body.health.ok).toBe(true)
      expect(healthy.body.health.detail).toContain('2 model(s) advertised')

      const rejected = await admin.request('/api/providers/uncapped-bad/test', { method: 'POST' })
      expect(rejected.status).toBe(200)
      expect(rejected.body.health.ok).toBe(false)
      expect(rejected.body.health.detail).toContain('401')
    } finally {
      await admin.request('/api/providers/uncapped-test', { method: 'DELETE' })
      await admin.request('/api/providers/uncapped-bad', { method: 'DELETE' })
    }

    expect((await admin.request('/api/auth/me')).body.spendUncapped).toBe(false)
    expect((await admin.request('/api/admin/overview')).body.spendUncapped).toBe(false)
  })

  test('non-admin users cannot read admin endpoints or manage providers', async () => {
    const user = await new Client().bootstrap()
    await user.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })
    const overview = await user.request('/api/admin/overview')
    expect(overview.status).toBe(403)

    // Non-admins may manage their own personal providers, but never shared ones.
    const added = await user.request('/api/providers', {
      method: 'POST',
      body: { id: 'sneaky', kind: 'openai', label: 'Sneaky', baseUrl: 'https://example.test/v1' },
    })
    expect(added.status).toBe(200)
    expect(
      (added.body.providers as Array<{ id: string; scope: string }>).find((entry) => entry.id.endsWith('sneaky'))
        ?.scope,
    ).toBe('personal')

    const removed = await user.request('/api/providers/ollama', { method: 'DELETE' })
    expect(removed.status).toBe(403)

    const budget = await user.request('/api/admin/users/someone/budget', {
      method: 'PUT',
      body: { monthlyLimitUsd: 5 },
    })
    expect(budget.status).toBe(403)
  })
})

describe('health and static serving', () => {
  test('exposes health without authentication', async () => {
    const response = await fetch(`${BASE}/api/health`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; service: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe('adnova')
  })

  test('serves the client shell or a build notice at the root', async () => {
    const response = await fetch(BASE)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text.toLowerCase()).toContain('ad nova')
  })

  test('returns JSON 404 for unknown API routes', async () => {
    const response = await fetch(`${BASE}/api/does-not-exist`)
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: string }
    expect(body.error).toBe('Not found')
  })
})

describe('artifacts and integrations', () => {
  test('creates, lists, reads and deletes an artifact', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })
    const project = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Artifacts' },
    })
    expect(project.status).toBe(201)
    const projectId = project.body.project.id

    const created = await client.request(`/api/projects/${projectId}/artifacts`, {
      method: 'POST',
      body: { title: 'Plan', kind: 'doc', content: '# Plan\n\nDo the thing.' },
    })
    expect(created.status).toBe(201)
    const id = created.body.artifact.id

    const list = await client.request(`/api/projects/${projectId}/artifacts`)
    expect((list.body.artifacts as Array<{ id: string }>).map((a) => a.id)).toContain(id)

    const read = await client.request(`/api/artifacts/${id}`)
    expect(read.body.artifact.content).toContain('Do the thing')

    const db = new Db(join(dataDir, 'adnova.db'))
    try {
      const byTitle = readProjectData(db, projectId, 'plan')
      expect(byTitle.content).toContain('Do the thing')
      expect(readProjectData(db, projectId, id).title).toBe('Plan')
      const otherProject = await client.request('/api/projects', {
        method: 'POST',
        body: { name: 'Other library' },
      })
      expect(() => readProjectData(db, otherProject.body.project.id, id)).toThrow(
        'No project data named',
      )
    } finally {
      db.close()
    }

    const removed = await client.request(`/api/artifacts/${id}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect((await client.request(`/api/artifacts/${id}`)).status).toBe(404)

    // The panel lists the newest 100; an all-artifacts export must not be capped.
    const exportDb = new Db(join(dataDir, 'adnova.db'))
    try {
      for (let index = 0; index < 101; index += 1) {
        insertArtifact(exportDb, {
          projectId,
          title: `Note ${index}`,
          kind: 'doc',
          content: `Content ${index}`,
        })
      }
    } finally {
      exportDb.close()
    }
    const limited = await client.request(`/api/projects/${projectId}/artifacts`)
    expect(limited.body.artifacts).toHaveLength(100)
    const complete = await client.request(`/api/projects/${projectId}/artifacts?all=1`)
    expect(complete.body.artifacts).toHaveLength(101)
  }, 20_000)

  test('verifies a GitHub token before storing it and never returns it', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password1234' },
    })

    const rejected = await client.request('/api/integrations/github', {
      method: 'POST',
      body: { token: 'ghp_wrongtoken1234567890' },
    })
    expect(rejected.status).toBe(400)

    const connected = await client.request('/api/integrations/github', {
      method: 'POST',
      body: { token: 'ghp_testtoken1234567890' },
    })
    expect(connected.status).toBe(201)
    expect(connected.body.account).toBe('octocat')

    const list = await client.request('/api/integrations')
    expect(list.body.integrations).toHaveLength(1)
    expect(JSON.stringify(list.body)).not.toContain('ghp_testtoken')

    const id = list.body.integrations[0].id
    expect((await client.request(`/api/integrations/${id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await client.request('/api/integrations')).body.integrations).toHaveLength(0)
  })
})

describe('chat project data attachments', () => {
  test('pins an excerpt of every attached entry within the context budget', () => {
    const entries = Array.from({ length: 8 }, (_, index) => ({
      id: `art_${index}`,
      title: `Data ${index}`,
      kind: 'doc' as const,
      bytes: 1999,
      updatedAt: 1,
      content: `marker-${index}\n${'x'.repeat(1990)}`,
    }))
    const context = projectDataContext(entries)
    for (const entry of entries) {
      expect(context).toContain(`marker-${entry.id.slice(-1)}`)
    }
    expect(context).toContain('call read_project_data with "art_0"')
    expect(context).not.toContain('x'.repeat(601))
    expect(context.length).toBeLessThan(7000)
  })

  test('accepts eight attachments and rejects foreign or oversized sets', async () => {
    const client = await new Client().bootstrap()
    const registered = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: `attach-${Date.now()}@example.com`, password: 'password1234' },
    })
    expect(registered.status).toBe(201)
    const project = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Chat data' },
    })
    const projectId = project.body.project.id as string
    const other = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Chat data other' },
    })
    const otherProjectId = other.body.project.id as string

    const artifactIds: string[] = []
    for (let index = 0; index < 8; index += 1) {
      const created = await client.request(`/api/projects/${projectId}/artifacts`, {
        method: 'POST',
        body: { title: `Data ${index}`, kind: 'table', content: `month,total\nJan,${index}` },
      })
      expect(created.status).toBe(201)
      artifactIds.push(created.body.artifact.id)
    }

    // A data library entry from another project cannot be pinned into this one,
    // and the refused message is never stored.
    const foreign = await client.request(`/api/projects/${otherProjectId}/artifacts`, {
      method: 'POST',
      body: { title: 'Foreign data', kind: 'doc', content: 'belongs elsewhere' },
    })
    expect(foreign.status).toBe(201)
    const before = await client.request(`/api/projects/${projectId}/messages`)
    const rejected = await client.request(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      body: { message: 'read the other project file', artifactIds: [foreign.body.artifact.id] },
    })
    expect(rejected.status).toBe(404)
    expect(String(rejected.body.error)).toContain('No project data named')
    const after = await client.request(`/api/projects/${projectId}/messages`)
    expect(after.body.messages).toHaveLength(before.body.messages.length)

    // Nine distinct ids are refused before any lookup; eight are accepted.
    const overLimit = await client.request(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      body: {
        message: 'use all the files',
        artifactIds: Array.from({ length: 9 }, (_, index) => `art_missing_${index}`),
      },
    })
    expect(overLimit.status).toBe(413)
    expect(String(overLimit.body.error)).toContain('at most 8')

    const accepted = await client.request(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      body: { message: 'summarise the attached data', artifactIds },
    })
    expect(accepted.status).toBe(202)
    expect(String(accepted.body.runId).startsWith('arun_')).toBe(true)
  }, 20_000)
})

describe('project secrets API', () => {
  test('stores, lists names only, and deletes a secret', async () => {
    const client = await new Client().bootstrap()
    const registered = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: `secrets-${Date.now()}@example.com`, password: 'password1234' },
    })
    expect(registered.status).toBe(201)

    const created = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Secrets project', template: 'empty' },
    })
    expect(created.status).toBe(201)
    const projectId = created.body.project.id as string

    const invalidName = await client.request(`/api/projects/${projectId}/secrets/lower-case`, {
      method: 'PUT',
      body: { value: 'nope' },
    })
    expect(invalidName.status).toBe(400)

    const saved = await client.request(`/api/projects/${projectId}/secrets/API_TOKEN`, {
      method: 'PUT',
      body: { value: 'super-secret-value-1234' },
    })
    expect(saved.status).toBe(200)
    expect(saved.body.secret.name).toBe('API_TOKEN')
    expect(JSON.stringify(saved.body)).not.toContain('super-secret-value-1234')

    const list = await client.request(`/api/projects/${projectId}/secrets`)
    expect(list.status).toBe(200)
    expect(list.body.secrets.map((secret: { name: string }) => secret.name)).toEqual(['API_TOKEN'])
    expect(JSON.stringify(list.body)).not.toContain('super-secret-value-1234')

    const missing = await client.request(`/api/projects/${projectId}/secrets/NOT_THERE`, {
      method: 'DELETE',
    })
    expect(missing.status).toBe(404)

    const removed = await client.request(`/api/projects/${projectId}/secrets/API_TOKEN`, {
      method: 'DELETE',
    })
    expect(removed.status).toBe(200)
    const after = await client.request(`/api/projects/${projectId}/secrets`)
    expect(after.body.secrets).toEqual([])
  })
})

describe('preview captures', () => {
  test('lists and serves a project’s screenshots and nothing else', async () => {
    const client = await new Client().bootstrap()
    const registered = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: `captures-${Date.now()}@example.com`, password: 'password1234' },
    })
    expect(registered.status).toBe(201)

    const project = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Captures', template: 'empty' },
    })
    const projectId = project.body.project.id as string
    const other = await client.request('/api/projects', {
      method: 'POST',
      body: { name: 'Other captures', template: 'empty' },
    })
    const otherId = other.body.project.id as string

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const dir = join(dataDir, 'screenshots', projectId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'preview-test.png'), png)

    expect((await new Client().request(`/api/projects/${projectId}/screenshots`)).status).toBe(401)

    const list = await client.request(`/api/projects/${projectId}/screenshots`)
    expect(list.status).toBe(200)
    expect(list.body.screenshots).toHaveLength(1)
    expect(list.body.screenshots[0]).toMatchObject({
      name: 'preview-test.png',
      bytes: png.length,
      url: `/api/projects/${projectId}/screenshots/preview-test.png`,
    })

    const image = await client.request(list.body.screenshots[0].url)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(image.headers.get('x-content-type-options')).toBe('nosniff')

    // A different project, a missing name and a traversal attempt are all 404.
    expect(
      (await client.request(`/api/projects/${otherId}/screenshots/preview-test.png`)).status,
    ).toBe(404)
    expect((await client.request(`/api/projects/${projectId}/screenshots/missing.png`)).status).toBe(404)
    expect(
      (await client.request(`/api/projects/${projectId}/screenshots/${encodeURIComponent('../../x.png')}`))
        .status,
    ).toBe(404)
  })
})

void stat
