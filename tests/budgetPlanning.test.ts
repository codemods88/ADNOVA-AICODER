import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentOrchestrator,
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
})
