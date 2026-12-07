import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentOrchestrator,
  EventBus,
  LocalCommandRunner,
  MockProvider,
  ModelGateway,
  defaultModelsFor,
  type ProviderConfig,
} from '@adnova/core'
import { Db } from '../server/src/db'
import { UsageLedger } from '../server/src/usage'

let root = ''
let db: Db
let ledger: UsageLedger

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-planning-budget-'))
  db = new Db(join(root, 'test.db'))
  ledger = new UsageLedger(db)
  db.run(
    "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u-plan', 'u-plan@example.com', 'x', 'user', 'free', ?)",
    Date.now(),
  )
  db.run(
    `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
     VALUES ('u-plan', 'paid:coder', 'paid', 100, 100, 2, ?)`,
    Date.now(),
  )
  // $2 already spent against a $1 monthly allotment.
  ledger.setBudget('u-plan', 1, 'admin')
})

afterAll(async () => {
  db.close()
  await rm(root, { recursive: true, force: true })
})

describe('planning-call budget refusal', () => {
  test('a refused planning call never reaches the provider and shows in admin recentBlocks', async () => {
    const config: ProviderConfig = {
      id: 'paid',
      kind: 'openai',
      label: 'Paid',
      baseUrl: 'https://example.test/v1',
      enabled: true,
    }
    const models = defaultModelsFor({
      ...config,
      models: [{ name: 'coder', inputPerMTokens: 1, outputPerMTokens: 2 }],
    })
    const provider = new MockProvider('paid')
    const gateway = new ModelGateway({
      models,
      providers: [provider],
      spendLimitUsd: 0,
      budgetFor: (userId) => {
        const budget = ledger.budgetFor(userId)
        return {
          limitUsd: budget.limitUsd,
          spentUsd: budget.spentUsd,
          dailyLimitUsd: budget.dailyLimitUsd,
          dailySpentUsd: budget.spentTodayUsd,
        }
      },
      onBlocked: (block) => ledger.recordBlock(block),
    })
    const orchestrator = new AgentOrchestrator({
      gateway,
      runner: new LocalCommandRunner({ cwd: root }),
    })

    // The manager's plan call hits the exhausted budget before the provider,
    // so the orchestrator falls back to its deterministic single-task plan.
    const plan = await orchestrator.plan('make a change', { userId: 'u-plan' })
    expect(plan.subtasks).toHaveLength(1)
    // Refused at the budget gate, so the provider never saw the request.
    expect(provider.calls).toHaveLength(0)

    const overview = ledger.adminOverview()
    expect(overview.blockedLast24h).toBeGreaterThanOrEqual(1)
    const block = overview.recentBlocks.find(
      (row) => row.userId === 'u-plan' && row.modelId === 'paid:coder',
    )
    expect(block).toMatchObject({
      email: 'u-plan@example.com',
      window: 'monthly',
      source: 'call',
      limitUsd: 1,
      spentUsd: 2,
    })
  })

  test('a full run refuses its sub-agent call and releases the run reservation', async () => {
    const runId = 'arun_planning_budget'
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u-run', 'u-run@example.com', 'x', 'user', 'free', ?)",
      Date.now(),
    )
    ledger.setBudget('u-run', 1, 'admin')
    // Admitted while under budget, holding $0.50 against the monthly limit.
    expect(ledger.reserveRun('u-run', runId).ok).toBe(true)
    expect(
      db.get<{ amount: number }>('SELECT amount_usd AS amount FROM budget_reservations WHERE run_id = ?', runId)
        ?.amount,
    ).toBe(0.5)
    db.run(
      `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
       VALUES ('u-run', 'paid:coder', 'paid', 100, 100, 2, ?)`,
      Date.now(),
    )

    const config: ProviderConfig = {
      id: 'paid',
      kind: 'openai',
      label: 'Paid',
      baseUrl: 'https://example.test/v1',
      enabled: true,
    }
    const provider = new MockProvider('paid')
    const gateway = new ModelGateway({
      models: defaultModelsFor({
        ...config,
        models: [{ name: 'coder', inputPerMTokens: 1, outputPerMTokens: 2 }],
      }),
      providers: [provider],
      spendLimitUsd: 0,
      budgetFor: (userId) => {
        const budget = ledger.budgetFor(userId)
        return {
          limitUsd: budget.limitUsd,
          spentUsd: budget.spentUsd,
          dailyLimitUsd: budget.dailyLimitUsd,
          dailySpentUsd: budget.spentTodayUsd,
        }
      },
      onBlocked: (block) => ledger.recordBlock(block),
    })
    const bus = new EventBus()
    let resolveFinished!: () => void
    const finished = new Promise<void>((resolve) => (resolveFinished = resolve))
    // Mirrors the server's run_finished subscriber: the run stops holding its allowance.
    bus.subscribe((event) => {
      if (event.type === 'run_finished' && event.runId === runId) {
        ledger.releaseRun(runId)
        resolveFinished()
      }
    })
    const orchestrator = new AgentOrchestrator({
      gateway,
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
    })

    orchestrator.start({ runId, projectId: 'prj_budget', workspace: root, task: 'make a change', userId: 'u-run' })
    await finished

    // The planner and the sub-agent were both refused before transport.
    expect(provider.calls).toHaveLength(0)
    const run = orchestrator.getRun(runId)
    expect(run?.status).toBe('failed')
    expect(run?.subtasks[0]?.status).toBe('failed')
    expect(
      db.get('SELECT run_id FROM budget_reservations WHERE run_id = ?', runId),
    ).toBeNull()
  })
})
