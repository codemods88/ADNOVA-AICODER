import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../server/src/db'
import { UsageLedger } from '../server/src/usage'

let root = ''
let db: Db
let ledger: UsageLedger

/** A fixed point in May 2026 so month boundaries are deterministic. */
const NOW = Date.UTC(2026, 4, 15, 12)
const LAST_MONTH = Date.UTC(2026, 3, 10, 12)

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-usage-'))
  db = new Db(join(root, 'test.db'))
  db.run(
    `INSERT INTO plans (id, name, monthly_price_gbp, daily_token_limit, allowed_models_json, features_json, monthly_budget_usd)
     VALUES ('pro', 'Pro', 0, 1000000, '[]', '{}', 50)`,
  )
  db.run(
    "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u1', 'u1@example.com', 'x', 'user', 'pro', ?)",
    NOW,
  )
  const spend = (cost: number, at: number) =>
    db.run(
      `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
       VALUES ('u1', 'model', 'provider', 100, 100, ?, ?)`,
      cost,
      at,
    )
  spend(10, NOW)
  spend(20, LAST_MONTH)
  ledger = new UsageLedger(db)
})

afterAll(async () => {
  db.close()
  await rm(root, { recursive: true, force: true })
})

describe('per-user monthly budget', () => {
  test('falls back to the plan allotment and only counts the current UTC month', () => {
    const budget = ledger.budgetFor('u1', NOW)
    expect(budget.source).toBe('plan')
    expect(budget.limitUsd).toBe(50)
    expect(budget.spentUsd).toBe(10)
    expect(budget.remainingUsd).toBe(40)
    expect(budget.resetsAt).toBe(Date.UTC(2026, 5, 1))

    // A new month starts a fresh window with no spending yet.
    const june = ledger.budgetFor('u1', Date.UTC(2026, 5, 2))
    expect(june.spentUsd).toBe(0)
    expect(june.remainingUsd).toBe(50)
  })

  test('a per-user override wins, blocks at 100% and clears back to the plan', () => {
    ledger.setBudget('u1', 5, 'admin')
    const small = ledger.budgetFor('u1', NOW)
    expect(small.source).toBe('user')
    expect(small.limitUsd).toBe(5)
    expect(small.remainingUsd).toBe(0)

    const blocked = ledger.checkBudget('u1', NOW)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.status).toBe(402)
      expect(blocked.reason).toContain('Monthly budget reached')
      expect(blocked.reason).toContain('resets on 2026-06-01')
    }

    // Clearing the override inherits the plan's larger allotment again.
    ledger.setBudget('u1', null, 'admin')
    const inherited = ledger.budgetFor('u1', NOW)
    expect(inherited.source).toBe('plan')
    expect(inherited.limitUsd).toBe(50)
    expect(ledger.checkBudget('u1', NOW).ok).toBe(true)
  })

  test('an admin reset starts a fresh window without changing the limit', () => {
    ledger.setBudget('u1', 5, 'admin')
    expect(ledger.budgetFor('u1', NOW).remainingUsd).toBe(0)
    ledger.resetBudget('u1', 'admin')
    const reset = ledger.budgetFor('u1', NOW)
    expect(reset.limitUsd).toBe(5)
    expect(reset.spentUsd).toBe(0)
    expect(reset.remainingUsd).toBe(5)
    expect(ledger.checkBudget('u1').ok).toBe(true)

    // Spend after the reset counts against the fresh window.
    ledger.record({
      userId: 'u1',
      modelId: 'model',
      providerId: 'provider',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      costUsd: 2,
    })
    expect(ledger.budgetFor('u1').remainingUsd).toBe(3)
  })

  test('warns at 80% and 95%, and projects month end from the burn rate', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u3', 'u3@example.com', 'x', 'user', 'pro', ?)",
      NOW,
    )
    const spend = (cost: number) =>
      db.run(
        `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
         VALUES ('u3', 'model', 'provider', 1, 1, ?, ?)`,
        cost,
        NOW,
      )

    spend(41)
    const warned = ledger.budgetFor('u3', NOW)
    expect(warned.usedPercent).toBe(82)
    expect(warned.level).toBe('warn')

    const monthStart = Date.UTC(2026, 4, 1)
    const windowMs = Date.UTC(2026, 5, 1) - monthStart
    const projected = Math.round((41 / ((NOW - monthStart) / windowMs)) * 100) / 100
    expect(projected).toBeGreaterThan(80)
    expect(warned.projectedMonthEndUsd).toBeCloseTo(projected, 2)

    spend(7)
    expect(ledger.budgetFor('u3', NOW).level).toBe('critical')

    spend(2)
    expect(ledger.budgetFor('u3', NOW).level).toBe('exhausted')
  })

  test('a user with no allotment anywhere is unlimited by the budget gate', () => {
    db.run("INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u2', 'u2@example.com', 'x', 'user', 'free', ?)", NOW)
    const budget = ledger.budgetFor('u2', NOW)
    expect(budget.source).toBe('none')
    expect(budget.limitUsd).toBe(0)
    expect(ledger.checkBudget('u2', NOW).ok).toBe(true)
  })
})
