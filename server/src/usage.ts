import type { Db } from './db'
import type { TokenUsage } from '@adnova/core'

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
  /** Model ids or "provider:*" entries; empty means no restriction. */
  allowedModels: string[]
}

const FALLBACK_PLAN: PlanLimits = { planId: 'free', dailyTokenLimit: 200_000, allowedModels: [] }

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
    const columns = 'p.id, p.daily_token_limit, p.allowed_models_json'
    const row =
      this.db.get<{ id: string; daily_token_limit: number; allowed_models_json: string }>(
        `SELECT ${columns} FROM subscriptions s JOIN plans p ON p.id = s.plan_id
         WHERE s.user_id = ? AND s.status = 'active'
         ORDER BY s.started_at DESC LIMIT 1`,
        userId,
      ) ??
      this.db.get<{ id: string; daily_token_limit: number; allowed_models_json: string }>(
        `SELECT ${columns} FROM users u JOIN plans p ON p.id = u.plan WHERE u.id = ?`,
        userId,
      )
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
      allowedModels,
    }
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
    return {
      costUsd: Number(totals?.cost ?? 0),
      tokens: Number(totals?.tokens ?? 0),
      users: Number(users?.n ?? 0),
      projects: Number(projects?.n ?? 0),
      runs: Number(runs?.n ?? 0),
      recent: recent.map((r) => ({ day: r.day, tokens: Number(r.tokens ?? 0), costUsd: Number(r.cost ?? 0) })),
    }
  }
}
