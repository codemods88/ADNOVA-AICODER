import { useCallback, useEffect, useState } from 'react'
import { api, formatMoney, formatTokens } from '../api'

interface Overview {
  usage: {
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
      email: string | null
      window: 'monthly' | 'daily'
      modelId: string | null
      limitUsd: number
      spentUsd: number
      runId: string | null
      source: string | null
      at: number
    }>
  }
  spendLimitUsd: number
  /** Paid inference is authorised but no limit is set. */
  spendUncapped: boolean
  unpricedModels: Array<{ id: string; providerId: string; name: string; label: string }>
  sandboxMode: string
  adsEnabled: boolean
  providers: Array<{ id: string; kind: string; label: string; baseUrl: string; hasKey: boolean; models: Array<{ name: string }> }>
  terminals: number
}

interface UserBudget {
  limitUsd: number
  source: 'user' | 'plan' | 'none'
  spentUsd: number
  remainingUsd: number
  resetsAt: number
  dailyLimitUsd: number
  spentTodayUsd: number
  dailyRemainingUsd: number
}

interface UserRow {
  id: string
  email: string
  name: string
  role: string
  plan: string
  created_at: number
  last_login_at: number | null
  disabled: number
  project_count: number
  budget: UserBudget
}

interface CampaignRow {
  id: string
  name: string
  advertiser: string
  slot: string
  body: string
  url: string
  active: number
  impressions: number
  clicks: number
}

interface CampaignRow {
  id: string
  name: string
  advertiser: string
  slot: string
  body: string
  url: string
  active: number
  impressions: number
  clicks: number
}

interface BudgetAlertRow {
  id: number
  user_id: string
  email: string | null
  window_kind: 'monthly' | 'daily'
  threshold: number
  limit_usd: number
  spent_usd: number
  created_at: number
}

interface BudgetHistoryEvent {
  kind: 'change' | 'block'
  at: number
  action?: string
  window_kind: 'monthly' | 'daily'
  before_limit_usd?: number | null
  after_limit_usd?: number | null
  actor_email?: string | null
  reason?: string | null
  limit_usd?: number
  spent_usd?: number
  run_id?: string | null
  source?: string | null
  model_id?: string | null
}

interface AuditRow {
  id: number
  actor_id: string | null
  action: string
  target: string | null
  ip: string | null
  at: number
}

export function AdminScreen({
  notify,
  onOpenSettings,
}: {
  notify: (message: string, kind?: 'ok' | 'err') => void
  onOpenSettings: () => void
}) {
  const [overview, setOverview] = useState<Overview | null>(null)
  const [users, setUsers] = useState<UserRow[]>([])
  const [campaigns, setCampaigns] = useState<CampaignRow[]>([])
  const [audit, setAudit] = useState<AuditRow[]>([])
  const [alerts, setAlerts] = useState<BudgetAlertRow[]>([])
  const [history, setHistory] = useState<{ email: string; events: BudgetHistoryEvent[] } | null>(null)
  const [viewProjects, setViewProjects] = useState<{ email: string; projects: Array<{ id: string; name: string; created_at: number }> } | null>(null)
  const [tab, setTab] = useState<'overview' | 'users' | 'ads' | 'audit'>('overview')
  const [campaignForm, setCampaignForm] = useState({ name: '', advertiser: '', body: '', url: '', slot: 'sidebar' })
  const [userForm, setUserForm] = useState({ email: '', name: '', password: '', role: 'user' })
  const [showUserForm, setShowUserForm] = useState(false)
  const [selfId, setSelfId] = useState('')

  const load = useCallback(async () => {
    try {
      const [overviewData, usersData, campaignsData, auditData, alertData] = await Promise.all([
        api<Overview>('/api/admin/overview'),
        api<{ users: UserRow[]; selfId: string }>('/api/admin/users'),
        api<{ campaigns: CampaignRow[] }>('/api/admin/campaigns').catch(() => ({ campaigns: [] })),
        api<{ logs: AuditRow[] }>('/api/admin/audit'),
        api<{ alerts: BudgetAlertRow[] }>('/api/admin/alerts').catch(() => ({ alerts: [] })),
      ])
      setOverview(overviewData)
      setUsers(usersData.users)
      setSelfId(usersData.selfId)
      setCampaigns(campaignsData.campaigns)
      setAudit(auditData.logs)
      setAlerts(alertData.alerts)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load admin data', 'err')
    }
  }, [notify])

  useEffect(() => {
    void load()
  }, [load])

  const setRole = async (id: string, role: string) => {
    try {
      await api(`/api/admin/users/${id}/role`, { method: 'POST', body: { role } })
      await load()
      notify('Role updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update the role', 'err')
    }
  }

  const priceModel = async (model: { id: string; name: string }) => {
    const answer = window.prompt(
      `Prices for ${model.name} in USD per 1M tokens, as "input,output" (for example 0.15,0.60).`,
      '0.15,0.60',
    )
    if (answer === null) return
    const [input, output] = answer.split(',').map((part) => Number(part.trim()))
    try {
      await api(`/api/admin/models/${encodeURIComponent(model.id)}/price`, {
        method: 'PUT',
        body: { inputPerMTokens: input, outputPerMTokens: output },
      })
      await load()
      notify('Model price saved')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save the model price', 'err')
    }
  }

  const createUser = async (event: React.FormEvent) => {
    event.preventDefault()
    try {
      await api('/api/admin/users', { method: 'POST', body: userForm })
      setUserForm({ email: '', name: '', password: '', role: 'user' })
      setShowUserForm(false)
      await load()
      notify('Account created')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create the account', 'err')
    }
  }

  const setBudget = async (user: UserRow) => {
    const answer = window.prompt(
      `Monthly budget in USD for ${user.email}. Leave blank to inherit the plan, or 0 to clear it.`,
      user.budget.limitUsd > 0 ? String(user.budget.limitUsd) : '',
    )
    if (answer === null) return
    const value = answer.trim()
    const reason = window.prompt('Reason for the change (optional)') ?? ''
    try {
      await api(`/api/admin/users/${user.id}/budget`, {
        method: 'PUT',
        body: { monthlyLimitUsd: value === '' ? null : Number(value), reason },
      })
      await load()
      notify('Budget updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update the budget', 'err')
    }
  }

  const setDailyBudget = async (user: UserRow) => {
    const answer = window.prompt(
      `Daily burst limit in USD for ${user.email}. Leave blank or 0 for none.`,
      user.budget.dailyLimitUsd > 0 ? String(user.budget.dailyLimitUsd) : '',
    )
    if (answer === null) return
    const value = answer.trim()
    const reason = window.prompt('Reason for the change (optional)') ?? ''
    try {
      await api(`/api/admin/users/${user.id}/budget`, {
        method: 'PUT',
        body: { dailyLimitUsd: value === '' ? null : Number(value), reason },
      })
      await load()
      notify('Daily limit updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update the daily limit', 'err')
    }
  }

  const resetBudget = async (user: UserRow) => {
    if (!window.confirm(`Start a fresh spending window for ${user.email}? Usage so far this month stops counting against their budget.`)) return
    const reason = window.prompt('Reason for the reset (optional)') ?? ''
    try {
      await api(`/api/admin/users/${user.id}/budget/reset`, { method: 'POST', body: { reason } })
      await load()
      notify('Budget window reset')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not reset the budget', 'err')
    }
  }

  const openHistory = async (user: UserRow) => {
    try {
      const data = await api<{ email: string; events: BudgetHistoryEvent[] }>(
        `/api/admin/users/${user.id}/budget/history`,
      )
      setHistory({ email: data.email, events: data.events })
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load the budget history', 'err')
    }
  }

  const removeUser = async (user: UserRow) => {
    const projects = user.project_count
      ? `, ${user.project_count} project${user.project_count === 1 ? '' : 's'} and their workspace files`
      : ''
    if (!window.confirm(`Remove ${user.email}${projects}? This cannot be undone.`)) return
    try {
      await api(`/api/admin/users/${user.id}`, { method: 'DELETE' })
      await load()
      notify('Account removed')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not remove the account', 'err')
    }
  }

  const toggleDisableUser = async (user: UserRow) => {
    const willDisable = user.disabled === 0
    if (!window.confirm(`This will ${willDisable ? 'disable' : 'enable'} the account ${user.email}. They will ${willDisable ? 'not' : 'again'} be able to sign in or run agents.`)) return
    try {
      await api(`/api/admin/users/${user.id}/toggle-disable`, { method: 'POST' })
      await load()
      notify(`${willDisable ? 'Disabled' : 'Enabled'} account ${user.email}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update the account', 'err')
    }
  }

  const cancelUserRuns = async (user: UserRow) => {
    if (!window.confirm(`Cancel all running, planning and paused agent runs for ${user.email}?`)) return
    try {
      const data = await api<{ ok: boolean; cancelled: number; email: string }>(
        `/api/admin/users/${user.id}/cancel-runs`,
        { method: 'POST' },
      )
      await load()
      notify(`Cancelled ${data.cancelled} run${data.cancelled === 1 ? '' : 's'} for ${user.email}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not cancel runs', 'err')
    }
  }

  const viewUserProjects = async (user: UserRow) => {
    try {
      const data = await api<{ email: string; projects: Array<{ id: string; name: string; created_at: number }> }>(
        `/api/admin/users/${user.id}/projects`,
      )
      setViewProjects(data)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load projects', 'err')
    }
  }

  const createCampaign = async (event: React.FormEvent) => {
    event.preventDefault()
    try {
      await api('/api/admin/campaigns', { method: 'POST', body: { ...campaignForm, active: false } })
      setCampaignForm({ name: '', advertiser: '', body: '', url: '', slot: 'sidebar' })
      await load()
      notify('Campaign created (inactive)')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create the campaign', 'err')
    }
  }

  const toggleCampaign = async (id: string, active: boolean) => {
    try {
      await api(`/api/admin/campaigns/${id}`, { method: 'PATCH', body: { active } })
      await load()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update the campaign', 'err')
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Administration</h1>
          <p>Instance health, users, advertising configuration and the audit trail.</p>
        </div>
        <button className="btn" onClick={() => void load()}>Refresh</button>
      </div>

      <div className="nav-tabs" style={{ display: 'inline-flex', marginBottom: 18 }}>
        {(['overview', 'users', 'ads', 'audit'] as const).map((item) => (
          <button key={item} className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>
            {item === 'ads' ? 'Advertising' : item.charAt(0).toUpperCase() + item.slice(1)}
          </button>
        ))}
      </div>

      {tab === 'overview' && overview && (
        <>
          {overview.spendUncapped && (
            <div className="alert" role="alert" style={{ marginBottom: 16 }}>
              <span>
                <strong>Paid inference has no spending cap.</strong> A provider with an API key is
                enabled and <code className="mono">ADNOVA_SPEND_LIMIT_USD</code> is 0, so inference
                cost is unbounded. Set the limit above zero to bound spend.
              </span>
            </div>
          )}
          {overview.unpricedModels.length > 0 && (
            <div className="alert alert-warn" role="alert" style={{ marginBottom: 16 }}>
              <div>
                <strong>Unpriced paid models.</strong> Calls to these models are refused until
                both prices are set; otherwise their cost would record $0 and bypass budgets.
                <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                  {overview.unpricedModels.map((model) => (
                    <li key={model.id} style={{ fontSize: 12.5, marginBottom: 4 }}>
                      <span className="mono">{model.id}</span>{' '}
                      <button className="btn btn-sm" onClick={() => void priceModel(model)}>
                        Set price
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <div className="stat-grid">
            <div className="stat"><div className="k">Users</div><div className="v">{overview.usage.users}</div></div>
            <div className="stat"><div className="k">Projects</div><div className="v">{overview.usage.projects}</div></div>
            <div className="stat"><div className="k">Agent runs</div><div className="v">{overview.usage.runs}</div></div>
            <div className="stat"><div className="k">Tokens</div><div className="v">{formatTokens(overview.usage.tokens)}</div></div>
            <div className="stat"><div className="k">Inference cost</div><div className="v">{formatMoney(overview.usage.costUsd)}</div></div>
            <div className="stat">
              <div className="k">Spend cap</div>
              <div className="v">
                {overview.spendUncapped ? 'none — uncapped' : formatMoney(overview.spendLimitUsd)}
              </div>
            </div>
          </div>

          <section className="card panel-pad" style={{ marginTop: 18 }}>
            <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Top spenders this month</h2>
            {overview.usage.topSpenders.length === 0 ? (
              <p className="dim" style={{ margin: 0, fontSize: 12 }}>No spending recorded this month.</p>
            ) : (
              <table className="table">
                <thead><tr><th>Account</th><th>Spent</th><th>Budget</th></tr></thead>
                <tbody>
                  {overview.usage.topSpenders.map((row) => (
                    <tr key={row.userId}>
                      <td className="mono" style={{ fontSize: 12 }}>{row.email}</td>
                      <td>{formatMoney(row.costUsd)}</td>
                      <td>
                        {row.budgetLimitUsd > 0
                          ? `${row.usedPercent}% of ${formatMoney(row.budgetLimitUsd)}`
                          : <span className="dim">no budget</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card panel-pad" style={{ marginTop: 18 }}>
            <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Budget alerts</h2>
            {alerts.length === 0 ? (
              <p className="dim" style={{ margin: 0, fontSize: 12 }}>No budget thresholds crossed yet.</p>
            ) : (
              <table className="table">
                <thead><tr><th>Account</th><th>Window</th><th>Threshold</th><th>Spend</th><th>When</th></tr></thead>
                <tbody>
                  {alerts.slice(0, 10).map((alert) => (
                    <tr key={alert.id}>
                      <td className="mono" style={{ fontSize: 12 }}>{alert.email ?? alert.user_id}</td>
                      <td>{alert.window_kind}</td>
                      <td>{alert.threshold}%</td>
                      <td>{formatMoney(alert.spent_usd)} of {formatMoney(alert.limit_usd)}</td>
                      <td className="dim" style={{ fontSize: 12 }}>{new Date(alert.created_at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card panel-pad" style={{ marginTop: 18 }}>
            <div className="row-between" style={{ marginBottom: 10 }}>
              <h2 style={{ margin: 0, fontSize: 15 }}>Recent budget blocks</h2>
              <span className="badge">{overview.usage.blockedLast24h} in the last 24h</span>
            </div>
            {overview.usage.recentBlocks.length === 0 ? (
              <p className="dim" style={{ margin: 0, fontSize: 12 }}>No model calls or runs refused yet.</p>
            ) : (
              <table className="table">
                <thead><tr><th>Account</th><th>Window</th><th>Spend</th><th>Refused</th><th>When</th></tr></thead>
                <tbody>
                  {overview.usage.recentBlocks.map((block) => (
                    <tr key={block.id}>
                      <td className="mono" style={{ fontSize: 12 }}>{block.email ?? 'unknown'}</td>
                      <td>{block.window}</td>
                      <td>{formatMoney(block.spentUsd)} of {formatMoney(block.limitUsd)}</td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {block.source === 'run' ? `run ${block.runId ?? ''}` : block.modelId ?? 'call'}
                      </td>
                      <td className="dim" style={{ fontSize: 12 }}>{new Date(block.at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <div className="two-col" style={{ marginTop: 18 }}>
            <section className="card panel-pad">
              <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Daily tokens</h2>
              <div className="bar-chart">
                {overview.usage.recent.length === 0 && <span className="dim" style={{ fontSize: 12 }}>No usage recorded.</span>}
                {[...overview.usage.recent].reverse().map((day) => {
                  const max = Math.max(...overview.usage.recent.map((d) => d.tokens), 1)
                  return (
                    <div key={day.day} className="bar" style={{ height: `${Math.max(4, (day.tokens / max) * 100)}%` }}
                      title={`${day.day}: ${day.tokens.toLocaleString()} tokens`} />
                  )
                })}
              </div>
            </section>
            <section className="card panel-pad">
              <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Runtime</h2>
              <div className="kv"><span className="k">Sandbox mode</span><span className="v">{overview.sandboxMode}</span></div>
              <div className="kv"><span className="k">Advertising</span><span className="v">{overview.adsEnabled ? 'enabled' : 'disabled'}</span></div>
              <div className="kv"><span className="k">Open terminals</span><span className="v">{overview.terminals}</span></div>
              <div className="kv"><span className="k">Providers</span><span className="v">{overview.providers.length}</span></div>
            </section>
          </div>

          <h2 className="section-title">Providers</h2>
          <section className="card panel-pad">
            <div className="row-between" style={{ marginBottom: 10 }}>
              <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>
                Providers apply to every account. Add or delete them in Settings.
              </p>
              <button className="btn btn-sm" onClick={onOpenSettings}>
                Manage providers
              </button>
            </div>
            <table className="table">
              <thead><tr><th>Id</th><th>Kind</th><th>Endpoint</th><th>Models</th><th>Key</th></tr></thead>
              <tbody>
                {overview.providers.map((provider) => (
                  <tr key={provider.id}>
                    <td>{provider.id}</td>
                    <td><span className="badge">{provider.kind}</span></td>
                    <td className="mono">{provider.baseUrl}</td>
                    <td className="mono">{provider.models.map((m) => m.name).join(', ')}</td>
                    <td>{provider.hasKey ? 'yes' : 'no'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {tab === 'users' && (
        <>
          <div className="row-between" style={{ marginBottom: 12 }}>
            <p className="dim" style={{ margin: 0, fontSize: 13 }}>
              {users.length} account{users.length === 1 ? '' : 's'}. Administrators can create and
              remove accounts.
            </p>
            <button className="btn btn-primary btn-sm" onClick={() => setShowUserForm((open) => !open)}>
              {showUserForm ? 'Cancel' : 'Add user'}
            </button>
          </div>

          {showUserForm && (
            <section className="card panel-pad" style={{ marginBottom: 16 }}>
              <form onSubmit={createUser} className="two-col">
                <div>
                  <div className="field">
                    <label className="label" htmlFor="new-user-email">Email</label>
                    <input id="new-user-email" className="input" type="email" required value={userForm.email} onChange={(e) => setUserForm({ ...userForm, email: e.target.value })} />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-user-name">Name (optional)</label>
                    <input id="new-user-name" className="input" value={userForm.name} onChange={(e) => setUserForm({ ...userForm, name: e.target.value })} />
                  </div>
                </div>
                <div>
                  <div className="field">
                    <label className="label" htmlFor="new-user-password">Temporary password</label>
                    <input id="new-user-password" className="input" type="password" minLength={10} required autoComplete="new-password" value={userForm.password} onChange={(e) => setUserForm({ ...userForm, password: e.target.value })} />
                    <p className="hint">At least 10 characters with letters and numbers. Share it securely; the user can change it after signing in.</p>
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-user-role">Role</label>
                    <select id="new-user-role" className="select" value={userForm.role} onChange={(e) => setUserForm({ ...userForm, role: e.target.value })}>
                      <option value="user">user</option>
                      <option value="admin">admin</option>
                    </select>
                  </div>
                  <button className="btn btn-primary btn-sm" type="submit">Create account</button>
                </div>
              </form>
            </section>
          )}

          <section className="card panel-pad">
            <table className="table">
              <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Plan</th><th>Budget</th><th>Projects</th><th>Last login</th><th /></tr></thead>
              <tbody>
                {users.map((user) => {
                  const isSelf = user.id === selfId
                  return (
                    <tr key={user.id}>
                      <td>
                        {user.name}
                        {isSelf && <span className="badge badge-accent" style={{ marginLeft: 6 }}>you</span>}
                      </td>
                      <td className="mono">{user.email}</td>
                      <td><span className={`badge ${user.role === 'admin' ? 'badge-accent' : ''}`}>{user.role}</span></td>
                      <td>{user.plan}</td>
                      <td>
                        {user.budget.limitUsd > 0 ? (
                          <div>
                            <div className="mono" style={{ fontSize: 11.5 }}>
                              {formatMoney(user.budget.spentUsd)} / {formatMoney(user.budget.limitUsd)}
                            </div>
                            <div className="dim" style={{ fontSize: 11 }}>
                              {user.budget.source === 'plan' ? 'plan default' : 'per user'} · resets{' '}
                              {new Date(user.budget.resetsAt).toLocaleDateString()}
                            </div>
                          </div>
                        ) : (
                          <span className="dim">none</span>
                        )}
                        {user.budget.dailyLimitUsd > 0 && (
                          <div className="dim mono" style={{ fontSize: 11 }}>
                            daily {formatMoney(user.budget.spentTodayUsd)} / {formatMoney(user.budget.dailyLimitUsd)}
                          </div>
                        )}
                        <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                          <button className="btn btn-sm" onClick={() => void setBudget(user)}>Set</button>
                          <button className="btn btn-sm btn-ghost" onClick={() => void setDailyBudget(user)}>Daily</button>
                          <button className="btn btn-sm btn-ghost" onClick={() => void openHistory(user)}>History</button>
                          <button
                            className="btn btn-sm btn-ghost"
                            disabled={!user.budget.limitUsd}
                            onClick={() => void resetBudget(user)}
                            title="Start a fresh spending window"
                          >
                            Reset
                          </button>
                          <button
                            className={`btn btn-sm ${user.disabled === 1 ? 'btn-ghost' : 'btn-danger'}`}
                            onClick={() => void toggleDisableUser(user)}
                            disabled={isSelf}
                            title={user.disabled === 1 ? 'Enable account' : 'Disable account'}
                          >
                            {user.disabled === 1 ? 'Enable' : 'Disable'}
                          </button>
                          <button
                            className="btn btn-sm btn-ghost"
                            onClick={() => void cancelUserRuns(user)}
                            title="Cancel all running/planning/paused agent runs"
                          >
                            Cancel runs
                          </button>
                          <button
                            className="btn btn-sm btn-ghost"
                            onClick={() => void viewUserProjects(user)}
                            title="View this user's projects"
                          >
                            Projects ({user.project_count})
                          </button>
                        </div>
                      </td>
                      <td>{user.project_count}</td>
                      <td>{user.last_login_at ? new Date(user.last_login_at).toLocaleString() : 'never'}</td>
                      <td>
                        <div className="row">
                          <button className="btn btn-sm" disabled={isSelf} onClick={() => void setRole(user.id, user.role === 'admin' ? 'user' : 'admin')}>
                            {user.role === 'admin' ? 'Demote' : 'Make admin'}
                          </button>
                          <button className="btn btn-sm" disabled={isSelf} onClick={() => void removeUser(user)}>
                            Remove
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {users.length === 0 && <tr><td colSpan={8} className="dim">No accounts yet.</td></tr>}
              </tbody>
            </table>
          </section>

          {history && (
            <section className="card panel-pad" style={{ marginTop: 16 }}>
              <div className="row-between" style={{ marginBottom: 10 }}>
                <h2 style={{ margin: 0, fontSize: 15 }}>Budget history — {history.email}</h2>
                <button className="btn btn-sm btn-ghost" onClick={() => setHistory(null)}>Close</button>
              </div>
              {history.events.length === 0 ? (
                <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>No changes or blocks recorded.</p>
              ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                  {history.events.map((event, index) => (
                    <li
                      key={`${event.kind}-${event.at}-${index}`}
                      style={{
                        padding: '8px 0',
                        borderTop: index ? '1px solid rgba(127,127,127,0.22)' : undefined,
                      }}
                    >
                      <div style={{ fontSize: 13 }}>
                        {event.kind === 'block' ? (
                          <>
                            Blocked by the <strong>{event.window_kind}</strong> window:{' '}
                            {formatMoney(event.spent_usd ?? 0)} of {formatMoney(event.limit_usd ?? 0)} used
                            {event.run_id ? <> · <span className="mono">{event.run_id}</span></> : null}{' '}
                            <span className="dim">
                              {event.source === 'run' ? '(run start)' : '(model call)'}
                            </span>
                          </>
                        ) : (
                          <>
                            <strong>
                              {event.action === 'reset'
                                ? 'Window reset'
                                : event.window_kind === 'daily'
                                  ? 'Daily limit'
                                  : 'Monthly limit'}
                            </strong>{' '}
                            {event.before_limit_usd ? formatMoney(event.before_limit_usd) : 'none'} →{' '}
                            {event.after_limit_usd ? formatMoney(event.after_limit_usd) : 'none'}
                          </>
                        )}
                      </div>
                      <div className="dim" style={{ fontSize: 11.5 }}>
                        {new Date(event.at).toLocaleString()}
                        {event.actor_email ? ` · ${event.actor_email}` : ''}
                        {event.reason ? ` · ${event.reason}` : ''}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {viewProjects && (
            <section className="card panel-pad" style={{ marginTop: 16 }}>
              <div className="row-between" style={{ marginBottom: 10 }}>
                <h2 style={{ margin: 0, fontSize: 15 }}>Projects — {viewProjects.email}</h2>
                <button className="btn btn-sm btn-ghost" onClick={() => setViewProjects(null)}>Close</button>
              </div>
              {viewProjects.projects.length === 0 ? (
                <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>No projects yet.</p>
              ) : (
                <table className="table">
                  <thead><tr><th>Name</th><th>Created</th><th /></tr></thead>
                  <tbody>
                    {viewProjects.projects.map((project) => (
                      <tr key={project.id}>
                        <td className="mono">{project.name}</td>
                        <td>{new Date(project.created_at).toLocaleString()}</td>
                        <td>
                          <button className="btn btn-sm btn-ghost" onClick={() => setViewProjects(null)}>
                            Close
                          </button>
                        </td>
                      </tr>
                  ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
        </>
      )}

      {tab === 'ads' && (
        <>
          {!overview?.adsEnabled && (
            <div className="alert alert-warn" style={{ marginBottom: 16 }}>
              Advertising is disabled. Set <code className="mono">ADNOVA_ADS_ENABLED=1</code> to manage
              campaigns. No advertising is active by default, and project files are never sent to ad
              systems.
            </div>
          )}
          <section className="card panel-pad">
            <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Campaigns</h2>
            <table className="table">
              <thead><tr><th>Name</th><th>Advertiser</th><th>Slot</th><th>Impressions</th><th>Clicks</th><th>State</th><th /></tr></thead>
              <tbody>
                {campaigns.map((campaign) => (
                  <tr key={campaign.id}>
                    <td>{campaign.name}</td>
                    <td>{campaign.advertiser}</td>
                    <td><span className="badge">{campaign.slot}</span></td>
                    <td>{campaign.impressions}</td>
                    <td>{campaign.clicks}</td>
                    <td>{campaign.active ? <span className="badge badge-ok">active</span> : <span className="badge">paused</span>}</td>
                    <td>
                      <button className="btn btn-sm" disabled={!overview?.adsEnabled} onClick={() => void toggleCampaign(campaign.id, !campaign.active)}>
                        {campaign.active ? 'Pause' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))}
                {campaigns.length === 0 && <tr><td colSpan={7} className="dim">No campaigns yet.</td></tr>}
              </tbody>
            </table>

            <form onSubmit={createCampaign} style={{ marginTop: 18 }} className="two-col">
              <div>
                <div className="field">
                  <label className="label" htmlFor="camp-name">Campaign name</label>
                  <input id="camp-name" className="input" value={campaignForm.name} onChange={(e) => setCampaignForm({ ...campaignForm, name: e.target.value })} required />
                </div>
                <div className="field">
                  <label className="label" htmlFor="camp-advertiser">Advertiser</label>
                  <input id="camp-advertiser" className="input" value={campaignForm.advertiser} onChange={(e) => setCampaignForm({ ...campaignForm, advertiser: e.target.value })} />
                </div>
                <div className="field">
                  <label className="label" htmlFor="camp-slot">Slot</label>
                  <input id="camp-slot" className="input" value={campaignForm.slot} onChange={(e) => setCampaignForm({ ...campaignForm, slot: e.target.value })} />
                </div>
              </div>
              <div>
                <div className="field">
                  <label className="label" htmlFor="camp-body">Ad text</label>
                  <textarea id="camp-body" className="textarea" value={campaignForm.body} onChange={(e) => setCampaignForm({ ...campaignForm, body: e.target.value })} required />
                </div>
                <div className="field">
                  <label className="label" htmlFor="camp-url">Destination URL</label>
                  <input id="camp-url" className="input" type="url" value={campaignForm.url} onChange={(e) => setCampaignForm({ ...campaignForm, url: e.target.value })} required />
                </div>
                <button className="btn btn-primary btn-sm" type="submit" disabled={!overview?.adsEnabled}>Create campaign</button>
              </div>
            </form>
          </section>
        </>
      )}

      {tab === 'audit' && (
        <section className="card panel-pad">
          <table className="table">
            <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>IP</th></tr></thead>
            <tbody>
              {audit.map((row) => (
                <tr key={row.id}>
                  <td>{new Date(row.at).toLocaleString()}</td>
                  <td className="mono">{row.actor_id ?? 'system'}</td>
                  <td>{row.action}</td>
                  <td className="mono">{row.target ?? '—'}</td>
                  <td className="mono">{row.ip ?? '—'}</td>
                </tr>
              ))}
              {audit.length === 0 && <tr><td colSpan={5} className="dim">No audit entries.</td></tr>}
            </tbody>
          </table>
        </section>
      )}
    </div>
  )
}
