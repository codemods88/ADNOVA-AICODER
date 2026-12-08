import type { Db } from './db'
import type { EventBus, TokenUsage } from '@adnova/core'

export interface UsageSummary {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  costUsd: number
  runs: number
  byModel: Array<{ modelId: string; tokens: number; costUsd: number; calls: number }>
  byDay: Array<{ day: string; tokens: number; costUsd: number }>
  dailyTokenLimit: number
  tokensToday: number
}

export interface PlanLimits {
  planId: string
  dailyTokenLimit: number
  /** Monthly USD allotment from the plan; 0 means none. */
  monthlyBudgetUsd: number
  /** Model ids or "provider:*" entries; empty means no restriction. */
  allowedModels: string[]
}

export interface UserBudget {
  limitUsd: number
  source: 'user' | 'plan' | 'none'
  /** Start of the spending window, in ms. */
  periodStart: number
  /** When the calendar window rolls over, in ms (UTC month boundary). */
  resetsAt: number
  spentUsd: number
  remainingUsd: number
  /** Share of the allotment used, rounded to one decimal. */
  usedPercent: number
  /** UI band: ok (<80%), warn (>=80%), critical (>=95%), exhausted (>=100%). */
  level: 'ok' | 'warn' | 'critical' | 'exhausted'
  /** Spend extrapolated to the end of the window at the current burn rate. */
  projectedMonthEndUsd: number
  /** Optional daily burst limit that stacks with the monthly cap; 0 means none. */
  dailyLimitUsd: number
  spentTodayUsd: number
  dailyRemainingUsd: number
}

const FALLBACK_PLAN: PlanLimits = {
  planId: 'free',
  dailyTokenLimit: 200_000,
  monthlyBudgetUsd: 0,
  allowedModels: [],
}

export function utcMonthStart(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

export function utcNextMonthStart(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
}

export function utcDayStart(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

/** Allowance a single run reserves at admission; caps admission of parallel runs. */
const RUN_RESERVATION_USD = 0.5
/** Reservations from crashed runs stop counting after this long. */
const RESERVATION_TTL_MS = 6 * 60 * 60 * 1000

/** True when a plan allows the model (exact id, "provider:*" or "*"). */
export function modelAllowed(allowedModels: string[], modelId: string): boolean {
  if (!allowedModels.length) return true
  const provider = modelId.includes(':') ? modelId.split(':')[0]! : modelId
  return allowedModels.some(
    (entry) => entry === '*' || entry === modelId || entry === `${provider}:*`,
  )
}

/**
 * Records token usage per user/project/run, exposes the global spend figure the
 * gateway uses, and answers per-plan questions (daily tokens, allowed models).
 */
export class UsageLedger {
  private totalCostUsd: number

  constructor(private db: Db) {
    const row = this.db.get<{ total: number | null }>('SELECT SUM(cost_usd) AS total FROM usage_events')
    this.totalCostUsd = Number(row?.total ?? 0)
  }

  get spentUsd(): number {
    return this.totalCostUsd
  }

  record(input: {
    userId: string
    projectId?: string
    runId?: string
    modelId: string
    providerId: string
    usage: TokenUsage
    costUsd: number
  }): void {
    this.db.run(
      `INSERT INTO usage_events (user_id, project_id, run_id, model_id, provider_id, prompt_tokens, completion_tokens, cost_usd, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.userId,
      input.projectId ?? null,
      input.runId ?? null,
      input.modelId,
      input.providerId,
      input.usage.promptTokens,
      input.usage.completionTokens,
      input.costUsd,
      Date.now(),
    )
    this.totalCostUsd += input.costUsd
    this.checkBudgetAlerts(input.userId)
  }

  /**
   * Records 80/95/100% crossings once per user, window and period. Returns only
   * the thresholds this call created.
   */
  checkBudgetAlerts(
    userId: string,
    now = Date.now(),
  ): Array<{ window: 'monthly' | 'daily'; threshold: number; limitUsd: number; spentUsd: number }> {
    const budget = this.budgetFor(userId, now)
    const date = new Date(now)
    const monthKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
    const dayKey = date.toISOString().slice(0, 10)
    const windows: Array<{
      kind: 'monthly' | 'daily'
      limit: number
      spent: number
      periodKey: string
    }> = []
    if (budget.limitUsd > 0) {
      windows.push({ kind: 'monthly', limit: budget.limitUsd, spent: budget.spentUsd, periodKey: monthKey })
    }
    if (budget.dailyLimitUsd > 0) {
      windows.push({
        kind: 'daily',
        limit: budget.dailyLimitUsd,
        spent: budget.spentTodayUsd,
        periodKey: dayKey,
      })
    }

    const created: Array<{
      window: 'monthly' | 'daily'
      threshold: number
      limitUsd: number
      spentUsd: number
    }> = []
    for (const window of windows) {
      const percent = (window.spent / window.limit) * 100
      for (const threshold of [80, 95, 100]) {
        if (percent < threshold - 1e-9) continue
        const result = this.db.run(
          `INSERT OR IGNORE INTO budget_alerts
             (user_id, window_kind, period_key, threshold, limit_usd, spent_usd, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          userId,
          window.kind,
          window.periodKey,
          threshold,
          window.limit,
          window.spent,
          now,
        )
        if (result.changes > 0) {
          created.push({
            window: window.kind,
            threshold,
            limitUsd: window.limit,
            spentUsd: window.spent,
          })
        }
      }
    }
    return created
  }

  summary(userId: string, days = 14): UsageSummary {
    const since = Date.now() - days * 86_400_000
    const totals = this.db.get<{ p: number | null; c: number | null; cost: number | null; runs: number | null }>(
      `SELECT SUM(prompt_tokens) AS p, SUM(completion_tokens) AS c, SUM(cost_usd) AS cost, COUNT(DISTINCT run_id) AS runs
       FROM usage_events WHERE user_id = ? AND at >= ?`,
      userId,
      since,
    )
    const byModel = this.db.all<{ model_id: string; tokens: number; cost: number; calls: number }>(
      `SELECT model_id, SUM(prompt_tokens + completion_tokens) AS tokens, SUM(cost_usd) AS cost, COUNT(*) AS calls
       FROM usage_events WHERE user_id = ? AND at >= ? GROUP BY model_id ORDER BY tokens DESC`,
      userId,
      since,
    )
    const byDay = this.db.all<{ day: string; tokens: number; cost: number }>(
      `SELECT date(at / 1000, 'unixepoch') AS day,
              SUM(prompt_tokens + completion_tokens) AS tokens,
              SUM(cost_usd) AS cost
       FROM usage_events WHERE user_id = ? AND at >= ?
       GROUP BY day ORDER BY day ASC`,
      userId,
      since,
    )
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const today = this.db.get<{ tokens: number | null }>(
      `SELECT SUM(prompt_tokens + completion_tokens) AS tokens FROM usage_events WHERE user_id = ? AND at >= ?`,
      userId,
      todayStart.getTime(),
    )
    const promptTokens = Number(totals?.p ?? 0)
    const completionTokens = Number(totals?.c ?? 0)
    return {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      costUsd: Number(totals?.cost ?? 0),
      runs: Number(totals?.runs ?? 0),
      byModel: byModel.map((r) => ({
        modelId: r.model_id,
        tokens: Number(r.tokens ?? 0),
        costUsd: Number(r.cost ?? 0),
        calls: Number(r.calls ?? 0),
      })),
      byDay: byDay.map((r) => ({ day: r.day, tokens: Number(r.tokens ?? 0), costUsd: Number(r.cost ?? 0) })),
      dailyTokenLimit: this.dailyLimitFor(userId),
      tokensToday: Number(today?.tokens ?? 0),
    }
  }

  dailyLimitFor(userId: string): number {
    return this.planFor(userId).dailyTokenLimit
  }

  /** Active subscription first, then the user's own plan column, then defaults. */
  planFor(userId: string): PlanLimits {
    type PlanRow = { id: string; daily_token_limit: number; allowed_models_json: string; monthly_budget_usd: number }
    const columns = 'p.id, p.daily_token_limit, p.allowed_models_json, p.monthly_budget_usd'
    const row =
      this.db.get<PlanRow>(
        `SELECT ${columns} FROM subscriptions s JOIN plans p ON p.id = s.plan_id
         WHERE s.user_id = ? AND s.status = 'active'
         ORDER BY s.started_at DESC LIMIT 1`,
        userId,
      ) ?? this.db.get<PlanRow>(`SELECT ${columns} FROM users u JOIN plans p ON p.id = u.plan WHERE u.id = ?`, userId)
    if (!row) return { ...FALLBACK_PLAN, allowedModels: [] }
    let allowedModels: string[] = []
    try {
      const parsed: unknown = JSON.parse(row.allowed_models_json)
      if (Array.isArray(parsed)) {
        allowedModels = parsed.filter((entry): entry is string => typeof entry === 'string')
      }
    } catch {
      /* malformed plan data means no model restriction */
    }
    return {
      planId: row.id,
      dailyTokenLimit: Number(row.daily_token_limit),
      monthlyBudgetUsd: Number(row.monthly_budget_usd ?? 0),
      allowedModels,
    }
  }

  private spentBetween(userId: string, since: number): number {
    const row = this.db.get<{ cost: number | null }>(
      'SELECT SUM(cost_usd) AS cost FROM usage_events WHERE user_id = ? AND at >= ?',
      userId,
      since,
    )
    return Number(row?.cost ?? 0)
  }

  private personalSpentBetween(userId: string, since: number): number {
    const row = this.db.get<{ cost: number | null }>(
      `SELECT SUM(u.cost_usd) AS cost FROM usage_events u
         JOIN providers p ON p.id = u.provider_id
        WHERE u.user_id = ? AND p.owner_id = ? AND u.at >= ?`,
      userId,
      userId,
      since,
    )
    return Number(row?.cost ?? 0)
  }

  /** Total spend recorded against a project in a time window (all providers). */
  projectSpentBetween(projectId: string, since: number): number {
    const row = this.db.get<{ cost: number | null }>(
      'SELECT SUM(cost_usd) AS cost FROM usage_events WHERE project_id = ? AND at >= ?',
      projectId,
      since,
    )
    return Number(row?.cost ?? 0)
  }

  private reservedSince(userId: string, since: number): number {
    const row = this.db.get<{ amount: number | null }>(
      'SELECT SUM(amount_usd) AS amount FROM budget_reservations WHERE user_id = ? AND created_at >= ?',
      userId,
      since,
    )
    return Number(row?.amount ?? 0)
  }

  /**
   * Atomically admits a run against both windows: the check and the reservation
   * are one transaction, so two runs cannot claim the same remaining allowance.
   * Only part of the remaining budget is reserved per run (up to $0.50).
   */
  reserveRun(
    userId: string,
    runId: string,
    now = Date.now(),
  ):
    | { ok: true; budget: UserBudget }
    | {
        ok: false
        status: number
        reason: string
        block: { window: 'monthly' | 'daily'; limitUsd: number; spentUsd: number }
      } {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM budget_reservations WHERE created_at < ?', now - RESERVATION_TTL_MS)
      const budget = this.budgetFor(userId, now)
      const dayStart = utcDayStart(now)
      const monthlyReserved = budget.limitUsd > 0 ? this.reservedSince(userId, budget.periodStart) : 0
      const dailyReserved = budget.dailyLimitUsd > 0 ? this.reservedSince(userId, dayStart) : 0
      const monthlyLeft =
        budget.limitUsd > 0 ? budget.limitUsd - budget.spentUsd - monthlyReserved : Infinity
      const dailyLeft =
        budget.dailyLimitUsd > 0
          ? budget.dailyLimitUsd - budget.spentTodayUsd - dailyReserved
          : Infinity

      if (budget.dailyLimitUsd > 0 && dailyLeft <= 0) {
        return {
          ok: false as const,
          status: 402,
          reason:
            `Daily budget reached: $${budget.spentTodayUsd.toFixed(2)} of $${budget.dailyLimitUsd.toFixed(2)} used today (UTC).` +
            (dailyReserved > 0 ? ` $${dailyReserved.toFixed(2)} is reserved by running agents.` : '') +
            ' It resets at midnight UTC; an administrator can raise the daily burst limit under Admin → Users.',
          block: {
            window: 'daily' as const,
            limitUsd: budget.dailyLimitUsd,
            spentUsd: budget.spentTodayUsd,
          },
        }
      }
      if (budget.limitUsd > 0 && monthlyLeft <= 0) {
        const resets = new Date(budget.resetsAt).toISOString().slice(0, 10)
        return {
          ok: false as const,
          status: 402,
          reason:
            `Monthly budget reached: $${budget.spentUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)} used.` +
            (monthlyReserved > 0 ? ` $${monthlyReserved.toFixed(2)} is reserved by running agents.` : '') +
            ` It resets on ${resets} (UTC); an administrator can raise the allotment under Admin → Users.`,
          block: {
            window: 'monthly' as const,
            limitUsd: budget.limitUsd,
            spentUsd: budget.spentUsd,
          },
        }
      }

      const amount = Math.min(RUN_RESERVATION_USD, monthlyLeft, dailyLeft)
      if (Number.isFinite(amount) && amount > 0) {
        this.db.run(
          'INSERT OR REPLACE INTO budget_reservations (user_id, run_id, amount_usd, created_at) VALUES (?, ?, ?, ?)',
          userId,
          runId,
          amount,
          now,
        )
      }
      return { ok: true as const, budget }
    })
  }

  releaseRun(runId: string): void {
    this.db.run('DELETE FROM budget_reservations WHERE run_id = ?', runId)
  }

  /** Give a finished run's admission reservation back to the account. */
  releaseReservationsOnFinish(bus: EventBus): void {
    bus.subscribe((event) => {
      if (event.type === 'run_finished') this.releaseRun(event.runId)
    })
  }

  /** Audit trail for model calls refused by a budget. */
  recordBlock(
    record: {
      userId?: string
      window: 'daily' | 'monthly'
      modelId: string
      limitUsd: number
      spentUsd: number
      runId?: string
      source?: 'call' | 'run'
    },
    at = Date.now(),
  ): void {
    this.db.run(
      `INSERT INTO budget_blocks
         (user_id, window_kind, model_id, limit_usd, spent_usd, run_id, source, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      record.userId ?? null,
      record.window,
      record.modelId,
      record.limitUsd,
      record.spentUsd,
      record.runId ?? null,
      record.source ?? 'call',
      at,
    )
  }

  /**
   * The user's monthly USD allotment: a per-user override wins over the plan's
   * default. `period_start` is an admin reset anchor inside the current month.
   */
  budgetFor(userId: string, now = Date.now()): UserBudget {
    const plan = this.planFor(userId)
    const row = this.db.get<{
      monthly_limit_usd: number | null
      daily_limit_usd: number | null
      period_start: number | null
    }>('SELECT monthly_limit_usd, daily_limit_usd, period_start FROM user_budgets WHERE user_id = ?', userId)
    const override = row?.monthly_limit_usd == null ? 0 : Number(row.monthly_limit_usd)
    const limitUsd =
      override > 0 ? override : plan.monthlyBudgetUsd > 0 ? plan.monthlyBudgetUsd : 0
    const source: UserBudget['source'] =
      override > 0 ? 'user' : plan.monthlyBudgetUsd > 0 ? 'plan' : 'none'
    const monthStart = utcMonthStart(now)
    const anchor = Number(row?.period_start ?? 0)
    const periodStart = anchor > monthStart ? anchor : monthStart
    const spentUsd = this.spentBetween(userId, periodStart)
    const dayStart = utcDayStart(now)
    const spentTodayUsd = this.spentBetween(userId, dayStart)
    const dailyLimitUsd = Number(row?.daily_limit_usd ?? 0)
    const resetsAt = utcNextMonthStart(now)
    const windowMs = resetsAt - monthStart
    const elapsed = Math.min(Math.max(now - periodStart, 0), windowMs)
    const fraction = windowMs > 0 ? elapsed / windowMs : 0
    const usedPercent = limitUsd > 0 ? Math.round((spentUsd / limitUsd) * 1000) / 10 : 0
    const level: UserBudget['level'] =
      limitUsd <= 0 || spentUsd <= 0
        ? 'ok'
        : spentUsd >= limitUsd
          ? 'exhausted'
          : usedPercent >= 95
            ? 'critical'
            : usedPercent >= 80
              ? 'warn'
              : 'ok'
    return {
      limitUsd,
      source,
      periodStart,
      resetsAt,
      spentUsd,
      remainingUsd: limitUsd > 0 ? Math.max(0, limitUsd - spentUsd) : 0,
      usedPercent,
      level,
      projectedMonthEndUsd:
        fraction > 0 ? Math.round((spentUsd / fraction) * 100) / 100 : spentUsd,
      dailyLimitUsd,
      spentTodayUsd,
      dailyRemainingUsd: dailyLimitUsd > 0 ? Math.max(0, dailyLimitUsd - spentTodayUsd) : 0,
    }
  }

  /** Limits for providers owned by the user, independent of shared admin plans. */
  personalBudgetFor(userId: string, now = Date.now()) {
    const row = this.db.get<{
      personal_monthly_limit_usd: number | null
      personal_daily_limit_usd: number | null
    }>(
      'SELECT personal_monthly_limit_usd, personal_daily_limit_usd FROM user_budgets WHERE user_id = ?',
      userId,
    )
    const limitUsd = Number(row?.personal_monthly_limit_usd ?? 0)
    const dailyLimitUsd = Number(row?.personal_daily_limit_usd ?? 0)
    const spentUsd = this.personalSpentBetween(userId, utcMonthStart(now))
    const spentTodayUsd = this.personalSpentBetween(userId, utcDayStart(now))
    return {
      limitUsd,
      spentUsd,
      remainingUsd: limitUsd > 0 ? Math.max(0, limitUsd - spentUsd) : 0,
      dailyLimitUsd,
      spentTodayUsd,
      dailyRemainingUsd: dailyLimitUsd > 0 ? Math.max(0, dailyLimitUsd - spentTodayUsd) : 0,
      resetsAt: utcNextMonthStart(now),
    }
  }

  setPersonalBudget(
    userId: string,
    monthlyLimitUsd: number | null,
    dailyLimitUsd: number | null,
  ): void {
    this.db.run(
      `INSERT INTO user_budgets (user_id, personal_monthly_limit_usd, personal_daily_limit_usd, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         personal_monthly_limit_usd = excluded.personal_monthly_limit_usd,
         personal_daily_limit_usd = excluded.personal_daily_limit_usd,
         updated_at = excluded.updated_at`,
      userId,
      monthlyLimitUsd,
      dailyLimitUsd,
      Date.now(),
    )
  }

  checkBudget(
    userId: string,
    now = Date.now(),
  ): { ok: true; budget: UserBudget } | { ok: false; status: number; reason: string } {
    const budget = this.budgetFor(userId, now)
    // The shorter window is reported first when both are exhausted.
    if (budget.dailyLimitUsd > 0 && budget.dailyRemainingUsd <= 0) {
      return {
        ok: false,
        status: 402,
        reason:
          `Daily budget reached: $${budget.spentTodayUsd.toFixed(2)} of $${budget.dailyLimitUsd.toFixed(2)} used today (UTC). ` +
          'It resets at midnight UTC; an administrator can raise the daily burst limit under Admin → Users.',
      }
    }
    if (budget.limitUsd > 0 && budget.remainingUsd <= 0) {
      const resets = new Date(budget.resetsAt).toISOString().slice(0, 10)
      return {
        ok: false,
        status: 402,
        reason:
          `Monthly budget reached: $${budget.spentUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)} used. ` +
          `It resets on ${resets} (UTC); an administrator can raise the allotment under Admin → Users.`,
      }
    }
    return { ok: true, budget }
  }

  private recordBudgetHistory(entry: {
    userId: string
    action: string
    window: 'monthly' | 'daily'
    beforeUsd: number | null
    afterUsd: number | null
    actorId: string
    reason?: string
  }): void {
    this.db.run(
      `INSERT INTO budget_history
         (user_id, action, window_kind, before_limit_usd, after_limit_usd, actor_id, reason, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.userId,
      entry.action,
      entry.window,
      entry.beforeUsd,
      entry.afterUsd,
      entry.actorId,
      entry.reason ? entry.reason.slice(0, 500) : null,
      Date.now(),
    )
  }

  /** null or 0 clears the override so the user inherits the plan allotment. */
  setBudget(userId: string, limitUsd: number | null, adminId: string, reason?: string): void {
    const before =
      this.db.get<{ monthly_limit_usd: number | null }>(
        'SELECT monthly_limit_usd FROM user_budgets WHERE user_id = ?',
        userId,
      )?.monthly_limit_usd ?? null
    this.db.run(
      `INSERT INTO user_budgets (user_id, monthly_limit_usd, daily_limit_usd, period_start, updated_at, updated_by)
       VALUES (?, ?, NULL, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         monthly_limit_usd = excluded.monthly_limit_usd,
         period_start = NULL,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      userId,
      limitUsd !== null && limitUsd > 0 ? limitUsd : null,
      Date.now(),
      adminId,
    )
    this.recordBudgetHistory({
      userId,
      action: 'set_monthly',
      window: 'monthly',
      beforeUsd: before === null ? null : Number(before),
      afterUsd: limitUsd !== null && limitUsd > 0 ? limitUsd : null,
      actorId: adminId,
      reason,
    })
    // A lowered limit can already be past its thresholds; dedupe handles repeats.
    this.checkBudgetAlerts(userId)
  }

  /** null or 0 removes the daily burst limit; the monthly override is untouched. */
  setDailyBudget(userId: string, limitUsd: number | null, adminId: string, reason?: string): void {
    const before =
      this.db.get<{ daily_limit_usd: number | null }>(
        'SELECT daily_limit_usd FROM user_budgets WHERE user_id = ?',
        userId,
      )?.daily_limit_usd ?? null
    this.db.run(
      `INSERT INTO user_budgets (user_id, monthly_limit_usd, daily_limit_usd, period_start, updated_at, updated_by)
       VALUES (?, NULL, ?, NULL, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         daily_limit_usd = excluded.daily_limit_usd,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      userId,
      limitUsd !== null && limitUsd > 0 ? limitUsd : null,
      Date.now(),
      adminId,
    )
    this.recordBudgetHistory({
      userId,
      action: 'set_daily',
      window: 'daily',
      beforeUsd: before === null ? null : Number(before),
      afterUsd: limitUsd !== null && limitUsd > 0 ? limitUsd : null,
      actorId: adminId,
      reason,
    })
    this.checkBudgetAlerts(userId)
  }

  /** Starts a fresh spending window without changing the limit. */
  resetBudget(userId: string, adminId: string, reason?: string): void {
    const before =
      this.db.get<{ monthly_limit_usd: number | null }>(
        'SELECT monthly_limit_usd FROM user_budgets WHERE user_id = ?',
        userId,
      )?.monthly_limit_usd ?? null
    const now = Date.now()
    this.db.run(
      `INSERT INTO user_budgets (user_id, monthly_limit_usd, period_start, updated_at, updated_by)
       VALUES (?, NULL, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         period_start = excluded.period_start,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      userId,
      now,
      now,
      adminId,
    )
    this.recordBudgetHistory({
      userId,
      action: 'reset',
      window: 'monthly',
      beforeUsd: before === null ? null : Number(before),
      afterUsd: before === null ? null : Number(before),
      actorId: adminId,
      reason,
    })
  }

  tokensTodayFor(userId: string): number {
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const row = this.db.get<{ tokens: number | null }>(
      `SELECT SUM(prompt_tokens + completion_tokens) AS tokens
         FROM usage_events WHERE user_id = ? AND at >= ?`,
      userId,
      todayStart.getTime(),
    )
    return Number(row?.tokens ?? 0)
  }

  /**
   * Per-user gate for starting a run: the plan's model list and its daily token
   * budget. Checking at start bounds any single run's overshoot, not usage mid-run.
   */
  checkRunQuota(
    userId: string,
    modelId?: string,
  ): { ok: true } | { ok: false; status: number; reason: string } {
    const plan = this.planFor(userId)
    if (modelId && !modelAllowed(plan.allowedModels, modelId)) {
      return {
        ok: false,
        status: 403,
        reason: `Your ${plan.planId} plan does not include the model ${modelId}.`,
      }
    }
    if (plan.dailyTokenLimit > 0 && this.tokensTodayFor(userId) >= plan.dailyTokenLimit) {
      return {
        ok: false,
        status: 429,
        reason: `Daily token limit reached for the ${plan.planId} plan (${plan.dailyTokenLimit} tokens); it resets at midnight.`,
      }
    }
    return { ok: true }
  }

  adminOverview(): {
    costUsd: number
    users: number
    projects: number
    runs: number
    tokens: number
    recent: Array<{ day: string; tokens: number; costUsd: number }>
    topSpenders: Array<{
      userId: string
      email: string
      costUsd: number
      budgetLimitUsd: number
      usedPercent: number
    }>
    blockedLast24h: number
    recentBlocks: Array<{
      id: number
      userId: string | null
      email: string | null
      window: 'monthly' | 'daily'
      modelId: string | null
      limitUsd: number
      spentUsd: number
      runId: string | null
      source: string | null
      at: number
    }>
  } {
    const totals = this.db.get<{ tokens: number | null; cost: number | null }>(
      'SELECT SUM(prompt_tokens + completion_tokens) AS tokens, SUM(cost_usd) AS cost FROM usage_events',
    )
    const users = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')
    const projects = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM projects')
    const runs = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM agent_runs')
    const recent = this.db.all<{ day: string; tokens: number; cost: number }>(
      `SELECT date(at / 1000, 'unixepoch') AS day, SUM(prompt_tokens + completion_tokens) AS tokens, SUM(cost_usd) AS cost
       FROM usage_events GROUP BY day ORDER BY day DESC LIMIT 14`,
    )
    const spenders = this.db.all<{ id: string; email: string; cost: number | null }>(
      `SELECT u.id, u.email, SUM(e.cost_usd) AS cost
       FROM usage_events e JOIN users u ON u.id = e.user_id
       WHERE e.at >= ? GROUP BY u.id ORDER BY cost DESC LIMIT 5`,
      utcMonthStart(Date.now()),
    )
    const recentBlocks = this.db.all<{
      id: number
      user_id: string | null
      email: string | null
      window_kind: 'monthly' | 'daily'
      model_id: string | null
      limit_usd: number
      spent_usd: number
      run_id: string | null
      source: string | null
      at: number
    }>(
      `SELECT b.id, b.user_id, u.email, b.window_kind, b.model_id, b.limit_usd, b.spent_usd,
              b.run_id, b.source, b.at
       FROM budget_blocks b LEFT JOIN users u ON u.id = b.user_id
       ORDER BY b.at DESC, b.id DESC LIMIT 10`,
    )
    const blockedLast24h = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM budget_blocks WHERE at >= ?',
      Date.now() - 86_400_000,
    )
    return {
      costUsd: Number(totals?.cost ?? 0),
      tokens: Number(totals?.tokens ?? 0),
      users: Number(users?.n ?? 0),
      projects: Number(projects?.n ?? 0),
      runs: Number(runs?.n ?? 0),
      recent: recent.map((r) => ({ day: r.day, tokens: Number(r.tokens ?? 0), costUsd: Number(r.cost ?? 0) })),
      topSpenders: spenders.map((row) => {
        const budget = this.budgetFor(row.id)
        return {
          userId: row.id,
          email: row.email,
          costUsd: Number(row.cost ?? 0),
          budgetLimitUsd: budget.limitUsd,
          usedPercent: budget.usedPercent,
        }
      }),
      blockedLast24h: Number(blockedLast24h?.n ?? 0),
      recentBlocks: recentBlocks.map((row) => ({
        id: Number(row.id),
        userId: row.user_id,
        email: row.email,
        window: row.window_kind,
        modelId: row.model_id,
        limitUsd: Number(row.limit_usd),
        spentUsd: Number(row.spent_usd),
        runId: row.run_id,
        source: row.source,
        at: Number(row.at),
      })),
    }
  }
}
