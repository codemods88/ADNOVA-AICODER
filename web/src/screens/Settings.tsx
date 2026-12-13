import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, api, formatMoney, formatTokens, type Integration, type MeResponse } from '../api'
import type { Theme } from '../App'
import { MoonIcon, RefreshIcon, SunIcon } from '../components/Icons'
import { PROVIDER_PRESETS } from '../providerPresets'

interface ProviderView {
  id: string
  kind: string
  label: string
  baseUrl: string
  enabled: boolean
  hasKey: boolean
  models: Array<{ name: string; id: string; contextWindow: number; local: boolean }>
}

interface UserBudgetView {
  limitUsd: number
  source: 'user' | 'plan' | 'none'
  spentUsd: number
  remainingUsd: number
  resetsAt: number
  usedPercent: number
  level: 'ok' | 'warn' | 'critical' | 'exhausted'
  projectedMonthEndUsd: number
  dailyLimitUsd: number
  spentTodayUsd: number
  dailyRemainingUsd: number
}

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

export function SettingsScreen({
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
  const [name, setName] = useState(me.user.name)
  const [currentPassword, setCurrentPassword] = useState('')
  const [nextPassword, setNextPassword] = useState('')
  const [tokens, setTokens] = useState<Array<{ id: string; name: string; prefix: string; created_at: number; last_used_at: number | null }>>([])
  const [issuedToken, setIssuedToken] = useState<string | null>(null)
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [budget, setBudget] = useState<UserBudgetView | null>(null)
  const [health, setHealth] = useState<Record<string, string>>({})
  const [presetId, setPresetId] = useState(PROVIDER_PRESETS[0]!.id)
  const [providerForm, setProviderForm] = useState({
    id: PROVIDER_PRESETS[0]!.id,
    kind: PROVIDER_PRESETS[0]!.kind as string,
    label: PROVIDER_PRESETS[0]!.label,
    baseUrl: PROVIDER_PRESETS[0]!.baseUrl,
    apiKey: '',
    free: false,
    models: PROVIDER_PRESETS[0]!.models,
    contextOverrides: '',
  })
  const [integrations, setIntegrations] = useState<Integration[]>([])
  const [githubToken, setGithubToken] = useState('')
  const [busy, setBusy] = useState(false)
  /** Provider currently loaded into the form for editing (upsert on save). */
  const [editingProvider, setEditingProvider] = useState<string | null>(null)
  const [fallbackModel, setFallbackModel] = useState('')
  const providerFormRef = useRef<HTMLFormElement | null>(null)

  const load = useCallback(async () => {
    try {
      const [tokenData, providerData, usageData, integrationData, fallbackData] = await Promise.all([
        api<{ tokens: typeof tokens }>('/api/auth/tokens'),
        api<{ providers: ProviderView[] }>('/api/providers'),
        api<{ summary: UsageSummary; budget: UserBudgetView }>('/api/usage'),
        api<{ integrations: Integration[] }>('/api/integrations'),
        api<{ model: string }>('/api/settings/fallback-model'),
      ])
      setTokens(tokenData.tokens)
      setProviders(providerData.providers)
      setUsage(usageData.summary)
      setBudget(usageData.budget)
      setIntegrations(integrationData.integrations)
      setFallbackModel(fallbackData.model ?? '')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load settings', 'err')
    }
  }, [notify])

  useEffect(() => {
    void load()
  }, [load])

  const saveProfile = async (event: React.FormEvent) => {
    event.preventDefault()
    try {
      await api('/api/auth/profile', { method: 'PATCH', body: { name } })
      await onChanged()
      notify('Profile updated')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update profile', 'err')
    }
  }

  const changePassword = async (event: React.FormEvent) => {
    event.preventDefault()
    try {
      await api('/api/auth/password', { method: 'POST', body: { current: currentPassword, next: nextPassword } })
      setCurrentPassword('')
      setNextPassword('')
      notify('Password changed. Sign in again on your other devices.')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not change the password', 'err')
    }
  }

  const connectGithub = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      await api('/api/integrations/github', { method: 'POST', body: { token: githubToken } })
      setGithubToken('')
      await load()
      notify('GitHub connected')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not connect GitHub', 'err')
    } finally {
      setBusy(false)
    }
  }

  const disconnect = async (integration: Integration) => {
    if (!window.confirm(`Disconnect ${integration.label} (${integration.account ?? 'unknown'})?`)) return
    try {
      await api(`/api/integrations/${integration.id}`, { method: 'DELETE' })
      await load()
      notify('Integration disconnected')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not disconnect the integration', 'err')
    }
  }

  const createToken = async () => {
    try {
      const data = await api<{ token: string }>('/api/auth/tokens', {
        method: 'POST',
        body: { name: 'CLI token' },
      })
      setIssuedToken(data.token)
      notify('API token created — copy it now, it is not shown again')
      await load()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create a token', 'err')
    }
  }

  const revoke = async (id: string) => {
    try {
      await api(`/api/auth/tokens/${id}`, { method: 'DELETE' })
      await load()
      notify('Token revoked')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not revoke the token', 'err')
    }
  }

  const testProvider = async (id: string) => {
    setHealth((current) => ({ ...current, [id]: 'testing…' }))
    try {
      const data = await api<{ health: { ok: boolean; detail?: string; latencyMs?: number } | null }>(
        `/api/providers/${id}/test`,
        { method: 'POST', body: {} },
      )
      setHealth((current) => ({
        ...current,
        [id]: data.health
          ? `${data.health.ok ? 'OK' : 'FAILED'} · ${data.health.detail ?? ''} ${data.health.latencyMs ? `(${data.health.latencyMs}ms)` : ''}`
          : 'No health result',
      }))
    } catch (err) {
      setHealth((current) => ({ ...current, [id]: err instanceof Error ? err.message : 'failed' }))
    }
  }

  const deleteProvider = async (provider: ProviderView) => {
    if (
      !window.confirm(
        `Delete the ${provider.label} provider? Its models disappear from the model picker for everyone.`,
      )
    ) {
      return
    }
    setBusy(true)
    try {
      await api(`/api/providers/${provider.id}`, { method: 'DELETE' })
      setHealth((current) => {
        const next = { ...current }
        delete next[provider.id]
        return next
      })
      await load()
      await onChanged()
      notify(`Deleted ${provider.label}`)
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'Could not delete the provider', 'err')
    } finally {
      setBusy(false)
    }
  }

  const applyPreset = (id: string) => {
    setPresetId(id)
    const preset = PROVIDER_PRESETS.find((entry) => entry.id === id)
    if (!preset) return
    setProviderForm({
      id: preset.id,
      kind: preset.kind,
      label: preset.label,
      baseUrl: preset.baseUrl,
      // Never carry a secret from one provider into another by accident.
      apiKey: '',
      free: false,
      models: preset.models,
      contextOverrides: '',
    })
  }

  const discoverModels = async () => {
    setBusy(true)
    try {
      const data = await api<{ models: string[] }>('/api/providers/discover', {
        method: 'POST',
        body: {
          id: providerForm.id,
          kind: providerForm.kind,
          label: providerForm.label,
          baseUrl: providerForm.baseUrl,
          apiKey: providerForm.apiKey || undefined,
        },
      })
      setProviderForm((current) => ({ ...current, models: data.models.join(', ') }))
      notify(`Discovered ${data.models.length} model${data.models.length === 1 ? '' : 's'}. Save the provider to use them in chat.`)
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'Could not discover models', 'err')
    } finally {
      setBusy(false)
    }
  }

  const refreshProviderModels = async (provider: ProviderView) => {
    setHealth((current) => ({ ...current, [provider.id]: 'discovering models…' }))
    try {
      const data = await api<{ models: string[] }>(`/api/providers/${provider.id}/models/refresh`, {
        method: 'POST',
        body: {},
      })
      setHealth((current) => ({ ...current, [provider.id]: `${data.models.length} models available` }))
      await load()
      await onChanged()
      notify(`${provider.label}: ${data.models.length} models are now selectable in chat`)
    } catch (err) {
      setHealth((current) => ({ ...current, [provider.id]: err instanceof Error ? err.message : 'Discovery failed' }))
    }
  }

  const addProvider = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      const contextOverrides = parseContextOverrides(providerForm.contextOverrides)
      await api('/api/providers', {
        method: 'POST',
        body: {
          id: providerForm.id,
          kind: providerForm.kind,
          label: providerForm.label,
          baseUrl: providerForm.baseUrl,
          apiKey: providerForm.apiKey || undefined,
          free: providerForm.free,
          models: providerForm.models
            .split(',')
            .map((model) => model.trim())
            .filter(Boolean)
            .map((model) => ({
              name: model,
              ...(contextOverrides[model] ? { contextWindow: contextOverrides[model] } : {}),
            })),
        },
      })
      setProviderForm((current) => ({ ...current, apiKey: '' }))
      setEditingProvider(null)
      await load()
      await onChanged()
      notify('Provider saved')
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'Could not save the provider', 'err')
    } finally {
      setBusy(false)
    }
  }

  /** Loads an existing provider into the form; saving updates it in place. */
  const editProvider = (provider: ProviderView) => {
    setEditingProvider(provider.id)
    setPresetId('')
    setProviderForm({
      id: provider.id,
      kind: provider.kind,
      label: provider.label,
      baseUrl: provider.baseUrl,
      // Leave the key blank: an empty key keeps the stored one on save.
      apiKey: '',
      free: provider.models.every((model) => model.local),
      models: provider.models.map((model) => model.name).join(', '),
      contextOverrides: provider.models
        .map((model) => `${model.name}=${model.contextWindow}`)
        .join('\n'),
    })
    providerFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const cancelEditProvider = () => {
    setEditingProvider(null)
    const preset = PROVIDER_PRESETS[0]!
    setPresetId(preset.id)
    setProviderForm({
      id: preset.id,
      kind: preset.kind,
      label: preset.label,
      baseUrl: preset.baseUrl,
      apiKey: '',
      free: false,
      models: preset.models,
      contextOverrides: '',
    })
  }

  const saveFallbackModel = async () => {
    setBusy(true)
    try {
      await api('/api/settings/fallback-model', {
        method: 'PUT',
        body: { model: fallbackModel },
      })
      notify(fallbackModel ? 'Fallback model saved' : 'Fallback model cleared')
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'Could not save the fallback model', 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Settings</h1>
          <p>Account, model providers, API tokens and usage for this AD NOVA instance.</p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />} {theme === 'dark' ? 'Light theme' : 'Dark theme'}
          </button>
          <button className="btn" onClick={() => void load()}><RefreshIcon /> Refresh</button>
        </div>
      </div>

      {issuedToken && (
        <div className="alert alert-ok" style={{ marginBottom: 16 }}>
          <div style={{ minWidth: 0 }}>
            <strong>Copy this API token now</strong>
            <div className="mono" style={{ wordBreak: 'break-all', marginTop: 4 }}>{issuedToken}</div>
            <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setIssuedToken(null)}>Dismiss</button>
          </div>
        </div>
      )}

      <div className="two-col">
        <section className="card panel-pad">
          <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>Profile</h2>
          <form onSubmit={saveProfile}>
            <div className="field">
              <label className="label" htmlFor="display-name">Display name</label>
              <input id="display-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="field">
              <label className="label">Email</label>
              <input className="input" value={me.user.email} disabled />
            </div>
            <div className="row-between">
              <span className="badge badge-accent">{me.user.role}</span>
              <button className="btn btn-primary btn-sm" type="submit">Save profile</button>
            </div>
          </form>

          <h2 style={{ margin: '22px 0 12px', fontSize: 16 }}>Password</h2>
          <form onSubmit={changePassword}>
            <div className="field">
              <label className="label" htmlFor="current-password">Current password</label>
              <input id="current-password" className="input" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" />
            </div>
            <div className="field">
              <label className="label" htmlFor="next-password">New password</label>
              <input id="next-password" className="input" type="password" value={nextPassword} onChange={(e) => setNextPassword(e.target.value)} autoComplete="new-password" minLength={10} />
            </div>
            <button className="btn btn-sm" type="submit" disabled={!currentPassword || nextPassword.length < 10}>
              Change password
            </button>
          </form>
        </section>

        <section className="card panel-pad">
          <div className="row-between" style={{ marginBottom: 12 }}>
            <h2 style={{ margin: 0, fontSize: 16 }}>Usage</h2>
            <span className="badge">{formatMoney(me.spentUsd)} spent</span>
          </div>
          {usage ? (
            <>
              <div className="stat-grid" style={{ marginBottom: 12 }}>
                <div className="stat">
                  <div className="k">Tokens (14d)</div>
                  <div className="v">{formatTokens(usage.totalTokens)}</div>
                </div>
                <div className="stat">
                  <div className="k">Today</div>
                  <div className="v">{formatTokens(usage.tokensToday)}</div>
                  <div className="hint" style={{ marginTop: 2 }}>limit {formatTokens(usage.dailyTokenLimit)}</div>
                </div>
                <div className="stat">
                  <div className="k">Runs</div>
                  <div className="v">{usage.runs}</div>
                </div>
                {budget && budget.limitUsd > 0 && (
                  <div className="stat">
                    <div className="k">Budget left</div>
                    <div className="v">{formatMoney(budget.remainingUsd)}</div>
                    <div className="hint" style={{ marginTop: 2 }}>
                      of {formatMoney(budget.limitUsd)} · projected {formatMoney(budget.projectedMonthEndUsd)} · resets{' '}
                      {new Date(budget.resetsAt).toLocaleDateString()}
                    </div>
                  </div>
                )}
                {budget && budget.dailyLimitUsd > 0 && (
                  <div className="stat">
                    <div className="k">Daily budget left</div>
                    <div className="v">{formatMoney(budget.dailyRemainingUsd)}</div>
                    <div className="hint" style={{ marginTop: 2 }}>
                      {formatMoney(budget.spentTodayUsd)} of {formatMoney(budget.dailyLimitUsd)} today · resets at midnight UTC
                    </div>
                  </div>
                )}
              </div>
              {budget && budget.dailyLimitUsd > 0 && budget.spentTodayUsd / budget.dailyLimitUsd >= 0.8 && (
                <div className="alert alert-warn" role="alert" style={{ marginBottom: 12 }}>
                  <span>
                    <strong>
                      {budget.spentTodayUsd >= budget.dailyLimitUsd
                        ? "Today's daily budget is used"
                        : budget.spentTodayUsd / budget.dailyLimitUsd >= 0.95
                          ? "95% of today's daily limit is used"
                          : "80% of today's daily limit is used"}
                    </strong>{' '}
                    ({formatMoney(budget.spentTodayUsd)} of {formatMoney(budget.dailyLimitUsd)}, {Math.floor((budget.spentTodayUsd / budget.dailyLimitUsd) * 100)}%).
                    It resets at midnight UTC.
                  </span>
                </div>
              )}
              {budget && budget.limitUsd > 0 && (budget.level === 'warn' || budget.level === 'critical') && (
                <div className="alert alert-warn" role="alert" style={{ marginBottom: 12 }}>
                  <span>
                    <strong>{budget.level === 'critical' ? '95% of your monthly budget is used' : '80% of your monthly budget is used'}</strong>{' '}
                    ({formatMoney(budget.spentUsd)} of {formatMoney(budget.limitUsd)}, {budget.usedPercent}%). At the
                    current rate you will reach about {formatMoney(budget.projectedMonthEndUsd)} by month end.
                  </span>
                </div>
              )}
              {budget && budget.limitUsd > 0 && budget.remainingUsd <= 0 && (
                <div className="alert alert-warn" role="alert" style={{ marginBottom: 12 }}>
                  <span>
                    Monthly budget used ({formatMoney(budget.spentUsd)} of {formatMoney(budget.limitUsd)}).
                    New agent runs are blocked until {new Date(budget.resetsAt).toLocaleDateString()} or an
                    administrator raises the allotment.
                  </span>
                </div>
              )}
              <div className="bar-chart" aria-label="Daily token usage">
                {usage.byDay.length === 0 && <span className="dim" style={{ fontSize: 12 }}>No usage recorded yet.</span>}
                {usage.byDay.map((day) => {
                  const max = Math.max(...usage.byDay.map((d) => d.tokens), 1)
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
                {usage.byModel.slice(0, 5).map((row) => (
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
          {me.spendUncapped ? (
            <div className="alert" role="alert" style={{ marginTop: 14 }}>
              <span>
                <strong>No spending cap.</strong> A provider has an API key and{" "}
                <code className="mono">ADNOVA_SPEND_LIMIT_USD</code> is 0, so paid inference is
                authorised with no ceiling. Spend is unbounded until you set the limit above zero.
              </span>
            </div>
          ) : (
            <div className="alert alert-warn" style={{ marginTop: 14 }}>
              <span>
                Hard spending limit: {formatMoney(me.spendLimitUsd)}. Cloud models become available
                when their provider has an API key; when a limit above zero is set it caps total
                spend. Set <code className="mono">ADNOVA_SPEND_LIMIT_USD</code> to add a cap.
              </span>
            </div>
          )}
        </section>
      </div>

      <h2 className="section-title">Integrations</h2>
      <section className="card panel-pad">
        <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>
          Connected apps let the agent read and act on your behalf. Tokens are encrypted at rest and
          are only used for the account that connected them.
        </p>
        <table className="table">
          <thead>
            <tr><th>App</th><th>Account</th><th>Connected</th><th /></tr>
          </thead>
          <tbody>
            {integrations.map((integration) => (
              <tr key={integration.id}>
                <td>{integration.label}</td>
                <td className="mono">{integration.account ?? '—'}</td>
                <td>{new Date(integration.created_at).toLocaleDateString()}</td>
                <td>
                  <button className="btn btn-sm" onClick={() => void disconnect(integration)}>Disconnect</button>
                </td>
              </tr>
            ))}
            {integrations.length === 0 && (
              <tr><td colSpan={4} className="dim">No integrations connected.</td></tr>
            )}
          </tbody>
        </table>

        <form onSubmit={connectGithub} style={{ marginTop: 18 }}>
          <h3 style={{ fontSize: 14, margin: '0 0 10px' }}>Connect GitHub</h3>
          <div className="field">
            <label className="label" htmlFor="github-token">Personal access token</label>
            <input
              id="github-token"
              className="input"
              type="password"
              autoComplete="off"
              required
              value={githubToken}
              onChange={(event) => setGithubToken(event.target.value)}
              placeholder="ghp_…"
            />
            <p className="hint">
              A fine-grained token with read access to your repositories and issues; add issue write
              if the agent should create issues. It is verified with GitHub before being stored.
            </p>
          </div>
          <button className="btn btn-primary btn-sm" type="submit" disabled={busy}>
            Connect GitHub
          </button>
        </form>
      </section>

      <h2 className="section-title">Model providers</h2>
      <section className="card panel-pad">
        <table className="table">
          <thead>
            <tr><th>Provider</th><th>Kind</th><th>Endpoint</th><th>Models</th><th>Key</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {providers.map((provider) => (
              <tr key={provider.id}>
                <td>{provider.label}</td>
                <td><span className="badge">{provider.kind}</span></td>
                <td className="mono">{provider.baseUrl}</td>
                <td className="mono">{provider.models.map((m) => m.name).join(', ') || '—'}</td>
                <td>{provider.hasKey ? <span className="badge badge-ok">configured</span> : <span className="badge">none</span>}</td>
                <td>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => void testProvider(provider.id)}>
                      Test
                    </button>
                    {me.user.role === 'admin' && (
                      <button
                        className="btn btn-sm"
                        onClick={() => editProvider(provider)}
                        title="Edit this provider's endpoint, key and model list"
                      >
                        Edit
                      </button>
                    )}
                    {me.user.role === 'admin' && (
                      <button
                        className="btn btn-sm"
                        onClick={() => void refreshProviderModels(provider)}
                        title="Discover the latest models and add them to the chat model selector"
                      >
                        Models
                      </button>
                    )}
                    {me.user.role === 'admin' && (
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => void deleteProvider(provider)}
                        disabled={busy}
                        title={`Delete ${provider.label}`}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  <div className="hint" style={{ marginTop: 4, maxWidth: 260 }}>{health[provider.id] ?? ''}</div>
                </td>
              </tr>
            ))}
            {providers.length === 0 && (
              <tr><td colSpan={6} className="dim">No providers configured.</td></tr>
            )}
          </tbody>
        </table>

        {me.user.role === 'admin' && (
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
            <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div className="field" style={{ marginBottom: 0, minWidth: 260, flex: 1 }}>
                <label className="label" htmlFor="fallback-model">Fallback model (when a model's provider fails)</label>
                <select
                  id="fallback-model"
                  className="select"
                  value={fallbackModel}
                  onChange={(event) => setFallbackModel(event.target.value)}
                >
                  <option value="">No fallback</option>
                  {providers.flatMap((provider) =>
                    provider.models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {provider.label} · {model.name}
                      </option>
                    )),
                  )}
                </select>
                <p className="hint">
                  When the selected model's provider errors, the agent retries the run on this model instead of failing.
                </p>
              </div>
              <button className="btn btn-sm" onClick={() => void saveFallbackModel()} disabled={busy}>
                Save fallback
              </button>
            </div>
          </div>
        )}

        {me.user.role === 'admin' ? (
          <form ref={providerFormRef} onSubmit={addProvider} style={{ marginTop: 18 }}>
            <h3 style={{ fontSize: 14, margin: '0 0 10px' }}>
              {editingProvider ? `Edit provider: ${editingProvider}` : 'Add or update a provider'}
            </h3>
            <div className="field">
              <label className="label" htmlFor="provider-preset">Service</label>
              <select id="provider-preset" className="select" value={presetId} onChange={(event) => applyPreset(event.target.value)}>
                {PROVIDER_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.label}</option>
                ))}
              </select>
              <p className="hint">
                {PROVIDER_PRESETS.find((preset) => preset.id === presetId)?.note ??
                  'Choose a protocol and enter any compatible endpoint.'}
              </p>
            </div>
            <div className="two-col">
              <div>
                <div className="field">
                  <label className="label" htmlFor="provider-id">Provider id</label>
                  <input id="provider-id" className="input" value={providerForm.id} onChange={(e) => setProviderForm({ ...providerForm, id: e.target.value })} required />
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-kind">Kind</label>
                  <select id="provider-kind" className="select" value={providerForm.kind} onChange={(e) => setProviderForm({ ...providerForm, kind: e.target.value })}>
                    <option value="ollama">Ollama native API</option>
                    <option value="openai">OpenAI-compatible API (hosted, local or custom)</option>
                    <option value="anthropic">Anthropic Messages API</option>
                  </select>
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-base">Base URL</label>
                  <input id="provider-base" className="input" value={providerForm.baseUrl} onChange={(e) => setProviderForm({ ...providerForm, baseUrl: e.target.value })} required />
                </div>
              </div>
              <div>
                <div className="field">
                  <label className="label" htmlFor="provider-label">Label</label>
                  <input id="provider-label" className="input" value={providerForm.label} onChange={(e) => setProviderForm({ ...providerForm, label: e.target.value })} />
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-key">API key (optional)</label>
                  <input id="provider-key" className="input" type="password" value={providerForm.apiKey} onChange={(e) => setProviderForm({ ...providerForm, apiKey: e.target.value })} placeholder="Stored encrypted with AES-256-GCM" autoComplete="off" />
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-free" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      id="provider-free"
                      type="checkbox"
                      checked={providerForm.free}
                      onChange={(event) => setProviderForm({ ...providerForm, free: event.target.checked })}
                    />
                    Free inference (no per-token cost)
                  </label>
                  <p className="hint">
                    Enable for free-tier cloud APIs and private inference servers. Disable for metered providers, then set model prices in Admin. The context window is configured separately below.
                  </p>
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-models">Models (comma separated)</label>
                  <textarea
                    id="provider-models"
                    className="input"
                    rows={4}
                    value={providerForm.models}
                    onChange={(e) => setProviderForm({ ...providerForm, models: e.target.value })}
                    placeholder="Discover models, or enter exact provider model names"
                    style={{ resize: 'vertical', fontFamily: 'inherit' }}
                  />
                  <p className="hint">
                    Every model listed here becomes selectable in the chat agent after saving. Leave this blank to discover models automatically.
                  </p>
                </div>
                <div className="field">
                  <label className="label" htmlFor="provider-context">Context window overrides (optional)</label>
                  <textarea
                    id="provider-context"
                    className="input"
                    rows={3}
                    value={providerForm.contextOverrides}
                    onChange={(e) => setProviderForm({ ...providerForm, contextOverrides: e.target.value })}
                    placeholder={'model-name=128000\nanother-model=32768'}
                    style={{ resize: 'vertical', fontFamily: 'monospace' }}
                  />
                  <p className="hint">
                    One <code className="mono">model=window</code> per line. Set this when a cloud model's real context window differs from the default (128k for hosted APIs, 32k for local Ollama).
                  </p>
                </div>
              </div>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn btn-sm" type="button" onClick={() => void discoverModels()} disabled={busy}>
                {busy ? 'Working…' : 'Discover models'}
              </button>
              <button className="btn btn-primary btn-sm" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save provider'}</button>
              {editingProvider && (
                <button className="btn btn-ghost btn-sm" type="button" onClick={cancelEditProvider} disabled={busy}>
                  Cancel edit
                </button>
              )}
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              Local/private OpenAI-compatible servers can leave the API key blank. Cloud providers need their real API key.
            </p>
          </form>
        ) : (
          <p className="hint" style={{ marginTop: 14 }}>Administrators can add and delete providers. Ask an admin to configure one.</p>
        )}
      </section>

      <h2 className="section-title">API tokens</h2>
      <section className="card panel-pad">
        <p className="dim" style={{ marginTop: 0, fontSize: 12.5 }}>
          Use a token with the <code className="mono">adnova</code> CLI: <code className="mono">adnova login --token …</code>
        </p>
        <table className="table">
          <thead><tr><th>Name</th><th>Prefix</th><th>Created</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {tokens.map((token) => (
              <tr key={token.id}>
                <td>{token.name}</td>
                <td className="mono">{token.prefix}…</td>
                <td>{new Date(token.created_at).toLocaleDateString()}</td>
                <td>{token.last_used_at ? new Date(token.last_used_at).toLocaleString() : 'never'}</td>
                <td><button className="btn btn-sm btn-danger" onClick={() => void revoke(token.id)}>Revoke</button></td>
              </tr>
            ))}
            {tokens.length === 0 && <tr><td colSpan={5} className="dim">No tokens yet.</td></tr>}
          </tbody>
        </table>
        <button className="btn btn-sm" onClick={() => void createToken()} style={{ marginTop: 12 }}>Create token</button>
      </section>
    </div>
  )
}

/**
 * Reads lines of the form `model-name=context-window` from the optional
 * override box. Invalid lines are ignored so a typo cannot silently set a
 * nonsense context size.
 */
function parseContextOverrides(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const line of text.split(/\r?\n/)) {
    const separator = line.lastIndexOf('=')
    if (separator < 1) continue
    const name = line.slice(0, separator).trim()
    const value = Number(line.slice(separator + 1).trim())
    if (name && Number.isFinite(value) && value >= 1024) out[name] = Math.floor(value)
  }
  return out
}
