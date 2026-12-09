import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../server/src/db'

/**
 * End-to-end budget test: the real server admits a run, its planner reaches a
 * gated fake provider, the account is exhausted while that call is in flight,
 * and the sub-agent call is refused. The reservation must be gone once the
 * server's own run_finished subscriber handles the failure.
 */

const PORT = 4800 + Math.floor(Math.random() * 200)
const BASE = `http://127.0.0.1:${PORT}`
let dataDir = ''
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let fake: ReturnType<typeof Bun.serve> | null = null
let providerCalls = 0
let releasePlan!: () => void
let planStarted!: () => void
const planGate = new Promise<void>((resolve) => (releasePlan = resolve))
const planReached = new Promise<void>((resolve) => (planStarted = resolve))

class Client {
  cookies = new Map<string, string>()
  csrf = ''

  async request(path: string, options: { method?: string; body?: unknown } = {}) {
    const method = options.method ?? 'GET'
    const headers: Record<string, string> = { origin: BASE, accept: 'application/json' }
    const cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookie) headers.cookie = cookie
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (method !== 'GET' && this.csrf) headers['x-adnova-csrf'] = this.csrf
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
    let body: any = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = text
    }
    return { status: response.status, body }
  }

  async bootstrap() {
    this.csrf = (await this.request('/api/auth/csrf')).body.csrfToken
    return this
  }
}

function sse(text: string): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
        ),
      )
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        ),
      )
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
          })}\n\n`,
        ),
      )
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

beforeAll(async () => {
  // A paid provider's planner returns a usable plan only after the test lets it.
  fake = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/v1/models') return Response.json({ data: [{ id: 'server-budget-coder' }] })
      if (path !== '/v1/chat/completions') return new Response('not found', { status: 404 })
      providerCalls += 1
      if (providerCalls > 1) return sse('unexpected sub-agent call')
      planStarted()
      await planGate
      return sse(
        JSON.stringify({
          summary: 'Do the change',
          subtasks: [
            { role: 'coding', title: 'Make the change', instructions: 'Change it', parallel: false },
          ],
        }),
      )
    },
  })

  dataDir = await mkdtemp(join(tmpdir(), 'adnova-server-budget-'))
  serverProc = Bun.spawn([process.execPath, 'server/src/index.ts'], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      ADNOVA_DATA_DIR: dataDir,
      ADNOVA_ALLOW_REGISTRATION: '1',
      ADNOVA_MOCK_PROVIDER: '0',
      ADNOVA_PUBLIC_URL: BASE,
      ADNOVA_ADMIN_EMAIL: 'root@adnova.test',
      ADNOVA_ADMIN_PASSWORD: 'rootpassword123',
      ADNOVA_SESSION_TTL_HOURS: '2',
      NODE_ENV: 'test',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return
    } catch {
      /* not up yet */
    }
    await Bun.sleep(250)
  }
  throw new Error('server did not start')
})

afterAll(async () => {
  serverProc?.kill()
  await serverProc?.exited
  fake?.stop(true)
  await rm(dataDir, { recursive: true, force: true })
})

describe('server budget reservation lifecycle', () => {
  test('the run_finished subscriber releases a reservation after the sub-agent is refused', async () => {
    const admin = await new Client().bootstrap()
    const login = await admin.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'root@adnova.test', password: 'rootpassword123' },
    })
    expect(login.status).toBe(200)

    const provider = await admin.request('/api/providers', {
      method: 'POST',
      body: {
        id: 'paid',
        kind: 'openai',
        label: 'Paid',
        baseUrl: `http://127.0.0.1:${fake!.port}/v1`,
        // The fake server runs on loopback, but this model stands in for a paid
        // upstream, so mark it explicitly non-local.
        models: [{ name: 'server-budget-coder', local: false }],
      },
    })
    expect(provider.status).toBe(200)
    // Remove the seeded local provider so the exhausted account has no free
    // model to soft-land on and the sub-agent call is refused outright.
    expect((await admin.request('/api/providers/ollama', { method: 'DELETE' })).status).toBe(200)
    const modelId = 'paid:server-budget-coder'
    expect(
      (
        await admin.request(`/api/admin/models/${encodeURIComponent(modelId)}/price`, {
          method: 'PUT',
          body: { inputPerMTokens: 1, outputPerMTokens: 2 },
        })
      ).status,
    ).toBe(200)

    const user = await new Client().bootstrap()
    const registered = await user.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'budget-run@example.com', password: 'password1234' },
    })
    expect(registered.status).toBe(201)
    const userId = registered.body.user.id as string
    const project = await user.request('/api/projects', { method: 'POST', body: { name: 'Budget' } })
    expect(project.status).toBe(201)
    const projectId = project.body.project.id as string
    expect(
      (
        await admin.request(`/api/admin/users/${userId}/budget`, {
          method: 'PUT',
          body: { monthlyLimitUsd: 2 },
        })
      ).status,
    ).toBe(200)

    const started = await user.request(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      body: { message: 'make the change', model: modelId },
    })
    expect(started.status).toBe(202)
    const runId = started.body.runId as string

    const db = new Db(join(dataDir, 'adnova.db'))
    try {
      // Admission put a slice of the budget aside for this run.
      const reservation = db.get<{ amount: number }>(
        'SELECT amount_usd AS amount FROM budget_reservations WHERE run_id = ?',
        runId,
      )
      expect(reservation?.amount).toBe(0.5)
      await planReached

      // Exhaust the account while the planning call is still in flight, so the
      // next (sub-agent) call is over budget.
      db.run(
        `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
         VALUES (?, ?, 'paid', 100, 100, 5, ?)`,
        userId,
        modelId,
        Date.now(),
      )
      releasePlan()

      const deadline = Date.now() + 10_000
      let remaining: unknown = {}
      let status: string | undefined
      while (Date.now() < deadline) {
        remaining = db.get('SELECT run_id FROM budget_reservations WHERE run_id = ?', runId)
        status = db.get<{ status: string }>('SELECT status FROM agent_runs WHERE id = ?', runId)?.status
        if (!remaining && status === 'failed') break
        await Bun.sleep(50)
      }
      expect(remaining).toBeNull()
      expect(status).toBe('failed')
      // Only the planner reached the provider; the sub-agent was refused and
      // the gateway recorded that refusal.
      expect(providerCalls).toBe(1)
      const block = db.get<{
        window_kind: string
        model_id: string
        limit_usd: number
        spent_usd: number
        run_id: string | null
        source: string | null
      }>(
        `SELECT window_kind, model_id, limit_usd, spent_usd, run_id, source
           FROM budget_blocks WHERE user_id = ? AND model_id = ? ORDER BY id DESC LIMIT 1`,
        userId,
        modelId,
      )
      expect(block).toMatchObject({
        window_kind: 'monthly',
        model_id: modelId,
        limit_usd: 2,
        spent_usd: 5,
        source: 'call',
      })
      // The sub-agent runs as a child of the admitted run.
      expect(block?.run_id?.startsWith(`${runId}:`)).toBe(true)
    } finally {
      db.close()
    }
  }, 30_000)
})
