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

  test('a daily burst limit stacks with the monthly cap and names the exhausted window', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u4', 'u4@example.com', 'x', 'user', 'pro', ?)",
      NOW,
    )
    const spend = (cost: number) =>
      db.run(
        `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
         VALUES ('u4', 'model', 'provider', 1, 1, ?, ?)`,
        cost,
        NOW,
      )
    ledger.setDailyBudget('u4', 5, 'admin')

    spend(3)
    const partial = ledger.budgetFor('u4', NOW)
    expect(partial.dailyLimitUsd).toBe(5)
    expect(partial.spentTodayUsd).toBe(3)
    expect(partial.dailyRemainingUsd).toBe(2)
    expect(partial.spentUsd).toBe(3)
    expect(partial.remainingUsd).toBe(47)
    expect(ledger.checkBudget('u4', NOW).ok).toBe(true)

    // The daily window hits 100% while the monthly one is only at 10%.
    spend(2)
    const dailyBlocked = ledger.checkBudget('u4', NOW)
    expect(dailyBlocked.ok).toBe(false)
    if (!dailyBlocked.ok) {
      expect(dailyBlocked.status).toBe(402)
      expect(dailyBlocked.reason).toContain('Daily budget reached')
      expect(dailyBlocked.reason).not.toContain('Monthly budget reached')
    }

    // The daily window is a UTC day: tomorrow the same spend no longer counts.
    const tomorrow = ledger.budgetFor('u4', NOW + 24 * 60 * 60 * 1000)
    expect(tomorrow.spentTodayUsd).toBe(0)
    expect(tomorrow.dailyRemainingUsd).toBe(5)
    expect(tomorrow.spentUsd).toBe(5)
    expect(ledger.checkBudget('u4', NOW + 24 * 60 * 60 * 1000).ok).toBe(true)

    // Both exhausted: the shorter window is named, and the daily limit survived
    // the monthly override being set.
    ledger.setBudget('u4', 5, 'admin')
    const both = ledger.budgetFor('u4', NOW)
    expect(both.limitUsd).toBe(5)
    expect(both.dailyLimitUsd).toBe(5)
    const bothBlocked = ledger.checkBudget('u4', NOW)
    expect(bothBlocked.ok).toBe(false)
    if (!bothBlocked.ok) expect(bothBlocked.reason).toContain('Daily budget reached')

    ledger.setDailyBudget('u4', null, 'admin')
    const monthlyOnly = ledger.checkBudget('u4', NOW)
    expect(monthlyOnly.ok).toBe(false)
    if (!monthlyOnly.ok) {
      expect(monthlyOnly.reason).toContain('Monthly budget reached')
      expect(monthlyOnly.reason).not.toContain('Daily budget')
    }
  })

  test('reserves remaining allowance atomically so concurrent runs cannot share it', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u5', 'u5@example.com', 'x', 'user', 'pro', ?)",
      NOW,
    )
    db.run(
      `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
       VALUES ('u5', 'model', 'provider', 1, 1, ?, ?)`,
      0.6,
      NOW,
    )
    ledger.setBudget('u5', 1, 'admin')

    const first = ledger.reserveRun('u5', 'run-a', NOW)
    expect(first.ok).toBe(true)
    // $0.40 was left; the whole remainder is now held by run-a.
    const second = ledger.reserveRun('u5', 'run-b', NOW)
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.status).toBe(402)
      expect(second.reason).toContain('Monthly budget reached')
      expect(second.reason).toContain('reserved by running agents')
    }

    // Releasing the first run's hold makes the allowance available again.
    ledger.releaseRun('run-a')
    expect(ledger.reserveRun('u5', 'run-b', NOW).ok).toBe(true)
    ledger.releaseRun('run-b')
  })

  test('reservations respect the daily window and stop counting after a release', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u6', 'u6@example.com', 'x', 'user', 'free', ?)",
      NOW,
    )
    db.run(
      `INSERT INTO usage_events (user_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
       VALUES ('u6', 'model', 'provider', 1, 1, 0.8, ?)`,
      NOW,
    )
    ledger.setDailyBudget('u6', 1, 'admin')

    expect(ledger.reserveRun('u6', 'run-c', NOW).ok).toBe(true)
    const blocked = ledger.reserveRun('u6', 'run-d', NOW)
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.reason).toContain('Daily budget reached')
      expect(blocked.reason).toContain('reserved by running agents')
    }

    // The next UTC day has its own window: neither yesterday's spend nor its
    // reservation is counted.
    const tomorrow = NOW + 24 * 60 * 60 * 1000
    expect(ledger.reserveRun('u6', 'run-e', tomorrow).ok).toBe(true)
    ledger.releaseRun('run-c')
    ledger.releaseRun('run-e')
  })

  test('records each 80/95/100 alert once per user and window', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u7', 'u7@example.com', 'x', 'user', 'pro', ?)",
      NOW,
    )
    ledger.setBudget('u7', 10, 'admin')
    const spend = (cost: number) =>
      ledger.record({
        userId: 'u7',
        modelId: 'model',
        providerId: 'provider',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        costUsd: cost,
      })

    spend(8)
    let rows = db.all<{ window_kind: string; threshold: number }>(
      "SELECT window_kind, threshold FROM budget_alerts WHERE user_id = 'u7' ORDER BY threshold",
    )
    expect(rows).toEqual([{ window_kind: 'monthly', threshold: 80 }])

    // Re-checking an already alerted threshold does not create another row.
    expect(ledger.checkBudgetAlerts('u7').length).toBe(0)
    spend(1.6)
    rows = db.all("SELECT window_kind, threshold FROM budget_alerts WHERE user_id = 'u7' ORDER BY threshold")
    expect(rows).toEqual([
      { window_kind: 'monthly', threshold: 80 },
      { window_kind: 'monthly', threshold: 95 },
    ])

    spend(0.5)
    expect(ledger.checkBudgetAlerts('u7').length).toBe(0)
    const final = db.all<{ threshold: number }>(
      "SELECT threshold FROM budget_alerts WHERE user_id = 'u7' ORDER BY threshold",
    )
    expect(final.map((row) => row.threshold)).toEqual([80, 95, 100])
  })

  test('daily crossings alert independently and dedupe per UTC day', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u8', 'u8@example.com', 'x', 'user', 'free', ?)",
      NOW,
    )
    ledger.setDailyBudget('u8', 1, 'admin')
    ledger.record({
      userId: 'u8',
      modelId: 'model',
      providerId: 'provider',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      costUsd: 0.9,
    })
    const daily = db.all<{ window_kind: string; threshold: number }>(
      "SELECT window_kind, threshold FROM budget_alerts WHERE user_id = 'u8' ORDER BY threshold",
    )
    expect(daily).toEqual([{ window_kind: 'daily', threshold: 80 }])

    ledger.record({
      userId: 'u8',
      modelId: 'model',
      providerId: 'provider',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      costUsd: 0.2,
    })
    expect(
      db.all<{ threshold: number }>(
        "SELECT threshold FROM budget_alerts WHERE user_id = 'u8' ORDER BY threshold",
      ),
    ).toEqual([{ threshold: 80 }, { threshold: 95 }, { threshold: 100 }])
  })

  test('records changes with before/after, actor and reason, and logs run blocks', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u9', 'u9@example.com', 'x', 'user', 'free', ?)",
      NOW,
    )
    ledger.setBudget('u9', 5, 'admin', 'trial uplift')
    ledger.setDailyBudget('u9', 2, 'admin2', 'burst for demo')
    ledger.setBudget('u9', 8, 'admin')
    ledger.resetBudget('u9', 'admin', 'support reset')

    const rows = db.all<{
      action: string
      window_kind: string
      before_limit_usd: number | null
      after_limit_usd: number | null
      actor_id: string
      reason: string | null
    }>(
      "SELECT action, window_kind, before_limit_usd, after_limit_usd, actor_id, reason FROM budget_history WHERE user_id = 'u9' ORDER BY id",
    )
    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatchObject({
      action: 'set_monthly',
      window_kind: 'monthly',
      before_limit_usd: null,
      after_limit_usd: 5,
      actor_id: 'admin',
      reason: 'trial uplift',
    })
    expect(rows[1]).toMatchObject({
      action: 'set_daily',
      window_kind: 'daily',
      before_limit_usd: null,
      after_limit_usd: 2,
      reason: 'burst for demo',
    })
    expect(rows[2]).toMatchObject({
      action: 'set_monthly',
      before_limit_usd: 5,
      after_limit_usd: 8,
      reason: null,
    })
    expect(rows[3]).toMatchObject({ action: 'reset', before_limit_usd: 8, after_limit_usd: 8 })

    ledger.recordBlock({
      userId: 'u9',
      window: 'daily',
      modelId: 'run',
      limitUsd: 2,
      spentUsd: 2,
      runId: 'run-9',
      source: 'run',
    })
    const block = db.get<{ window_kind: string; run_id: string; source: string; limit_usd: number }>(
      "SELECT window_kind, run_id, source, limit_usd FROM budget_blocks WHERE user_id = 'u9'",
    )
    expect(block).toMatchObject({ window_kind: 'daily', run_id: 'run-9', source: 'run', limit_usd: 2 })

    // The admin overview read path surfaces the block, including planning-style calls.
    const overview = ledger.adminOverview()
    expect(overview.blockedLast24h).toBeGreaterThanOrEqual(1)
    const recent = overview.recentBlocks.find((row) => row.runId === 'run-9')
    expect(recent).toMatchObject({
      email: 'u9@example.com',
      window: 'daily',
      source: 'run',
      limitUsd: 2,
      spentUsd: 2,
    })
  })

  test('alerts immediately when a limit is lowered below spend, without duplicating', () => {
    db.run(
      "INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u10', 'u10@example.com', 'x', 'user', 'free', ?)",
      NOW,
    )
    ledger.record({
      userId: 'u10',
      modelId: 'model',
      providerId: 'provider',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      costUsd: 8,
    })
    expect(
      db.all("SELECT id FROM budget_alerts WHERE user_id = 'u10'"),
    ).toHaveLength(0)

    // Setting a $5 monthly limit when $8 is already spent crosses all thresholds.
    ledger.setBudget('u10', 5, 'admin', 'tighten spend')
    const monthly = db.all<{ window_kind: string; threshold: number }>(
      "SELECT window_kind, threshold FROM budget_alerts WHERE user_id = 'u10' ORDER BY threshold",
    )
    expect(monthly).toEqual([
      { window_kind: 'monthly', threshold: 80 },
      { window_kind: 'monthly', threshold: 95 },
      { window_kind: 'monthly', threshold: 100 },
    ])

    // Raising it does not repeat them, and a lower daily limit alerts separately.
    ledger.setBudget('u10', 20, 'admin')
    expect(
      db.all("SELECT id FROM budget_alerts WHERE user_id = 'u10' AND window_kind = 'monthly'"),
    ).toHaveLength(3)
    ledger.setDailyBudget('u10', 6, 'admin', 'burst cap')
    const all = db.all<{ window_kind: string; threshold: number }>(
      "SELECT window_kind, threshold FROM budget_alerts WHERE user_id = 'u10' ORDER BY window_kind, threshold",
    )
    expect(all.filter((row) => row.window_kind === 'daily')).toEqual([
      { window_kind: 'daily', threshold: 80 },
      { window_kind: 'daily', threshold: 95 },
      { window_kind: 'daily', threshold: 100 },
    ])
    expect(all).toHaveLength(6)
  })

  test('a user with no allotment anywhere is unlimited by the budget gate', () => {
    db.run("INSERT INTO users (id, email, password_hash, role, plan, created_at) VALUES ('u2', 'u2@example.com', 'x', 'user', 'free', ?)", NOW)
    const budget = ledger.budgetFor('u2', NOW)
    expect(budget.source).toBe('none')
    expect(budget.limitUsd).toBe(0)
    expect(ledger.checkBudget('u2', NOW).ok).toBe(true)
  })
})
