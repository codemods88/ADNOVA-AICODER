import { useCallback, useEffect, useState } from 'react'
import { api, formatMoney, formatTokens, type MeResponse } from '../api'
import { type Theme } from '../App'
import { MoonIcon, SunIcon } from '../components/Icons'

interface UsageSummary {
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

interface BudgetInfo {
  limitUsd: number
  source: 'user' | 'plan' | 'none'
  spentUsd: number
  remainingUsd: number
  usedPercent: number
  level: 'ok' | 'warn' | 'critical' | 'exhausted'
  projectedMonthEndUsd: number
  dailyLimitUsd: number
  spentTodayUsd: number
  dailyRemainingUsd: number
}

interface UsageResponse {
  summary: UsageSummary
  budget: BudgetInfo
  spendLimitUsd: number
  spentUsd: number
}

interface UserUsage {
  usage: UsageSummary
  budget: BudgetInfo
  spendUncapped: boolean
  spendLimitUsd: number
}

export function StatsScreen({
  me,
  theme,
  setTheme,
  notify,
  onChanged,
}: {
  me: MeResponse
  theme: Theme
  setTheme: (theme: Theme) => void
  notify: (message: string, kind?: 'ok' | 'err') => void
  onChanged: () => Promise<MeResponse>
}) {
  const [userUsage, setUserUsage] = useState<UserUsage | null>(null)

  const load = useCallback(async () => {
    try {
      const data = await api<UsageResponse>('/api/usage')
      setUserUsage({
        usage: data.summary,
        budget: data.budget,
        spendUncapped: data.spendLimitUsd === 0,
        spendLimitUsd: data.spendLimitUsd,
      })
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load stats', 'err')
    }
  }, [notify])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>My Statistics</h1>
          <p>Your personal usage and spending summary</p>
        </div>
        <button className="btn" onClick={() => void load()}>Refresh</button>
      </div>

      <div className="two-col">
        <section className="card panel-pad">
          <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Usage Summary</h2>
          {userUsage ? (
            <>
              <div className="stat-grid" style={{ marginBottom: 12 }}>
                <div className="stat">
                  <div className="k">Tokens (total)</div>
                  <div className="v">{formatTokens(userUsage.usage.totalTokens)}</div>
                </div>
                <div className="stat">
                  <div className="k">Runs</div>
                  <div className="v">{userUsage.usage.runs}</div>
                </div>
                <div className="stat">
                  <div className="k">Cost</div>
                  <div className="v">{formatMoney(userUsage.usage.costUsd)}</div>
                </div>
              </div>

              <div className="stat-grid">
                <div className="stat">
                  <div className="k">Prompt tokens</div>
                  <div className="v">{formatTokens(userUsage.usage.promptTokens)}</div>
                </div>
                <div className="stat">
                  <div className="k">Completion tokens</div>
                  <div className="v">{formatTokens(userUsage.usage.completionTokens)}</div>
                </div>
                <div className="stat">
                  <div className="k">Today</div>
                  <div className="v">{formatTokens(userUsage.usage.tokensToday)}</div>
                  <div className="hint" style={{ marginTop: 2 }}>limit {formatTokens(userUsage.usage.dailyTokenLimit)}</div>
                </div>
              </div>

              {userUsage.spendUncapped ? (
                <div className="alert" role="alert" style={{ marginBottom: 14 }}>
                  <span>
                    <strong>No spending cap.</strong> Inference is authorised with no ceiling.
                    Spend is unbounded until an administrator sets a limit.
                  </span>
                </div>
              ) : (
                <div className="alert alert-warn" role="alert" style={{ marginBottom: 14 }}>
                  <span>
                    <strong>Spending limit:</strong> {formatMoney(userUsage.spendLimitUsd)}.
                    Set a limit above zero to cap total spend.
                  </span>
                </div>
              )}

              <div className="bar-chart" aria-label="Daily token usage">
                {userUsage.usage.byDay.length === 0 && (
                  <span className="dim" style={{ fontSize: 12 }}>No usage recorded yet.</span>
                )}
                {userUsage.usage.byDay.map((day) => {
                  const max = Math.max(...userUsage.usage.byDay.map((d) => d.tokens), 1)
                  return (
                    <div
                      key={day.day}
                      className="bar"
                      style={{ height: `${Math.max(4, (day.tokens / max) * 100)}%` }}
                      title={`${day.day}: ${day.tokens.toLocaleString()} tokens · ${formatMoney(day.costUsd)}`}
                    />
                  )
                })}
              </div>

              <div style={{ marginTop: 12 }}>
                {userUsage.usage.byModel.slice(0, 5).map((row) => (
                  <div className="kv" key={row.modelId}>
                    <span className="k mono">{row.modelId}</span>
                    <span className="v">{formatTokens(row.tokens)} · {formatMoney(row.costUsd)}</span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="dim">Loading usage…</p>
          )}
        </section>

        <section className="card panel-pad">
          <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Budget Overview</h2>
          {userUsage ? (
            <>
              <div className="stat-grid">
                <div className="stat">
                  <div className="k">Monthly limit</div>
                  <div className="v">{userUsage.budget.limitUsd > 0 ? formatMoney(userUsage.budget.limitUsd) : 'none'}</div>
                </div>
                <div className="stat">
                  <div className="k">Spent this month</div>
                  <div className="v">{formatMoney(userUsage.budget.spentUsd)}</div>
                </div>
                <div className="stat">
                  <div className="k">Remaining</div>
                  <div className="v">{formatMoney(userUsage.budget.remainingUsd)}</div>
                </div>
                <div className="stat">
                  <div className="k">Used</div>
                  <div className="v">{userUsage.budget.usedPercent}%</div>
                </div>
              </div>

              {userUsage.budget.level === 'critical' || userUsage.budget.level === 'warn' ? (
                <div className="alert alert-warn" role="alert" style={{ marginBottom: 12 }}>
                  <span>
                    <strong>{userUsage.budget.level === 'critical' ? '95%' : '80%' } of your monthly budget is used</strong>{' '}
                    ({formatMoney(userUsage.budget.spentUsd)} of {formatMoney(userUsage.budget.limitUsd)}, {userUsage.budget.usedPercent}%). At the
                    current rate you will reach about {formatMoney(userUsage.budget.projectedMonthEndUsd)} by month end.
                  </span>
                </div>
              ) : (
                <div className="stat" style={{ marginBottom: 12 }}>
                  <span>Budget level: <strong>{userUsage.budget.level}</strong></span>
                </div>
              )}

              {userUsage.budget.dailyLimitUsd > 0 && (
                <>
                  <div className="stat" style={{ marginBottom: 12 }}>
                    <div className="k">Daily limit</div>
                    <div className="v">{formatMoney(userUsage.budget.dailyLimitUsd)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Spent today</div>
                    <div className="v">{formatMoney(userUsage.budget.spentTodayUsd)}</div>
                  </div>
                  <div className="stat">
                    <div className="k">Daily remaining</div>
                    <div className="v">{formatMoney(userUsage.budget.dailyRemainingUsd)}</div>
                  </div>
                </>
              )}
            </>
          ) : (
            <p className="dim">Loading budget…</p>
          )}
        </section>
      </div>
    </div>
  )
}