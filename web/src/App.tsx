import { useCallback, useEffect, useState } from 'react'
import { api, ensureCsrf, type MeResponse, type Project } from './api'
import { AuthScreen } from './screens/Auth'
import { ProjectsScreen } from './screens/Projects'
import { WorkspaceScreen } from './screens/Workspace'
import { AdminScreen } from './screens/Admin'
import { SettingsScreen } from './screens/Settings'
import { StatsScreen } from './screens/StatsScreen'
import { ChatIcon, LogoutIcon, MoonIcon, SunIcon } from './components/Icons'
import { Logo } from './components/Logo'
import {
  alertCountLastDay,
  freshBudgetAlerts,
  rememberAlertIds,
  type AdminBudgetAlert,
} from './budgetAlerts'

export type Theme = 'dark' | 'light'
export type View = 'projects' | 'workspace' | 'admin' | 'settings' | 'stats'

interface Toast {
  id: number
  message: string
  kind: 'ok' | 'err'
}

interface BudgetView {
  limitUsd: number
  spentUsd: number
  usedPercent: number
  resetsAt: number
  dailyLimitUsd: number
  spentTodayUsd: number
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null)
  const [booting, setBooting] = useState(true)
  const [view, setView] = useState<View>('projects')
  const [project, setProject] = useState<Project | null>(null)
  const [theme, setTheme] = useState<Theme>(
    (document.documentElement.dataset.theme as Theme) ?? 'dark',
  )
  const [toasts, setToasts] = useState<Toast[]>([])
  const [budget, setBudget] = useState<BudgetView | null>(null)
  const [adminAlertCount, setAdminAlertCount] = useState(0)

  const notify = useCallback((message: string, kind: 'ok' | 'err' = 'ok') => {
    const id = Date.now() + Math.random()
    setToasts((current) => [...current, { id, message, kind }])
    setTimeout(() => setToasts((current) => current.filter((t) => t.id !== id)), 5000)
  }, [])

  const refreshMe = useCallback(async () => {
    const data = await api<MeResponse>('/api/auth/me')
    setMe(data)
    return data
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        await ensureCsrf()
        const data = await refreshMe()
        if (!cancelled) setMe(data)
      } catch {
        if (!cancelled) setMe(null)
      } finally {
        if (!cancelled) setBooting(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('adnova.theme', theme)
  }, [theme])

  // Global budget watcher: badge in the top bar and one toast per threshold,
  // window and period (the key survives reloads so polling cannot spam).
  useEffect(() => {
    if (!me) return
    let cancelled = false
    const check = async () => {
      try {
        const data = await api<{ budget: BudgetView }>('/api/usage')
        if (cancelled) return
        setBudget(data.budget)
        const windows: Array<{
          window: 'monthly' | 'daily'
          percent: number
          spent: number
          limit: number
          period: string
          resets: string
        }> = []
        if (data.budget.limitUsd > 0) {
          windows.push({
            window: 'monthly',
            percent: data.budget.usedPercent,
            spent: data.budget.spentUsd,
            limit: data.budget.limitUsd,
            period: new Date(data.budget.resetsAt).toISOString().slice(0, 7),
            resets: new Date(data.budget.resetsAt).toLocaleDateString(),
          })
        }
        if (data.budget.dailyLimitUsd > 0) {
          windows.push({
            window: 'daily',
            percent: (data.budget.spentTodayUsd / data.budget.dailyLimitUsd) * 100,
            spent: data.budget.spentTodayUsd,
            limit: data.budget.dailyLimitUsd,
            period: new Date().toISOString().slice(0, 10),
            resets: 'midnight UTC',
          })
        }
        for (const item of windows) {
          const level = item.percent >= 100 ? 100 : item.percent >= 95 ? 95 : item.percent >= 80 ? 80 : 0
          if (!level) continue
          const key = `adnova.budgetAlert.${me.user.id}.${item.window}.${level}.${item.period}`
          if (localStorage.getItem(key)) continue
          localStorage.setItem(key, '1')
          notify(
            `${item.window === 'daily' ? 'Daily' : 'Monthly'} budget ${level}% used: ` +
              `$${item.spent.toFixed(2)} of $${item.limit.toFixed(2)}` +
              (level === 100 ? ' — new runs are blocked' : '') +
              `. Resets ${item.resets}.`,
            'err',
          )
        }
      } catch {
        /* the badge is advisory; ignore transient failures */
      }
    }
    void check()
    const timer = setInterval(check, 60_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [me, notify])

  const openProject = (next: Project) => {
    setProject(next)
    setView('workspace')
  }

  const signOut = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} })
    } catch {
      /* session may already be gone */
    }
    setMe(null)
    setProject(null)
    setView('projects')
  }

  // Admins get a badge for the last day's alerts and one toast per new alert
  // id; the seen ids persist per admin so polling and reloads stay quiet.
  useEffect(() => {
    if (!me || me.user.role !== 'admin') return
    let cancelled = false
    const check = async () => {
      try {
        const data = await api<{ alerts: AdminBudgetAlert[] }>('/api/admin/alerts')
        if (cancelled) return
        setAdminAlertCount(alertCountLastDay(data.alerts))
        const storageKey = `adnova.adminBudgetAlerts.${me.user.id}`
        let seen: number[] = []
        let firstVisit = true
        try {
          const raw = localStorage.getItem(storageKey)
          if (raw) {
            seen = JSON.parse(raw)
            firstVisit = false
          }
        } catch {
          seen = []
        }
        const fresh = freshBudgetAlerts(data.alerts, seen)
        // The first visit records the existing backlog without replaying it.
        if (firstVisit && fresh.length) {
          localStorage.setItem(storageKey, JSON.stringify(rememberAlertIds(seen, data.alerts)))
          return
        }
        for (const alert of fresh) {
          notify(
            `${alert.email ?? 'A user'} reached ${alert.threshold}% of their ${alert.window_kind} budget: ` +
              `$${alert.spent_usd.toFixed(2)} of $${alert.limit_usd.toFixed(2)}.`,
            'err',
          )
        }
        if (fresh.length) {
          localStorage.setItem(storageKey, JSON.stringify(rememberAlertIds(seen, data.alerts)))
        }
      } catch {
        /* alerts are advisory; ignore transient failures */
      }
    }
    void check()
    const timer = setInterval(check, 60_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [me, notify])

  if (booting) {
    return (
      <div className="auth-shell">
        <div className="auth-brand">
          <Logo size={44} />
          <h1>Loading AD NOVA AI CODER…</h1>
          <p>Connecting to the local agent server.</p>
        </div>
        <div className="auth-panel" />
      </div>
    )
  }

  if (!me) {
    return (
      <>
        <AuthScreen
          onAuthenticated={async () => {
            await refreshMe()
            setView('projects')
          }}
        />
        <ToastStack toasts={toasts} />
      </>
    )
  }

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="topbar">
        <button
          className="brandmark"
          onClick={() => setView('projects')}
          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
          aria-label="AD NOVA AI CODER home"
        >
          <img src="/logo.svg" alt="" />
          <span className="name">AD NOVA</span>
        </button>
        <span className="divider" aria-hidden="true" />
        {view === 'workspace' && project ? (
          <span className="project-name" title={project.name}>
            {project.name}
          </span>
        ) : (
          <span className="badge badge-accent">AI CODER</span>
        )}
        <nav className="nav-tabs" aria-label="Primary">
          <button className={view === 'projects' || view === 'workspace' ? 'active' : ''} onClick={() => setView('projects')}>
            Projects
          </button>
          {me.user.role === 'admin' && (
            <button className={view === 'admin' ? 'active' : ''} onClick={() => setView('admin')}>
              Admin
              {adminAlertCount > 0 && (
                <span
                  className="badge badge-accent"
                  style={{ marginLeft: 6 }}
                  title={`${adminAlertCount} budget alert${adminAlertCount === 1 ? '' : 's'} in the last 24 hours`}
                >
                  {adminAlertCount}
                </span>
              )}
            </button>
          )}
          <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>
            Settings
          </button>
          {me.user.role !== 'admin' && (
            <button className={view === 'stats' ? 'active' : ''} onClick={() => setView('stats')}>
              Stats
            </button>
          )}
        </nav>
        <div className="topbar-right">
          {budget && (budget.limitUsd > 0 || budget.dailyLimitUsd > 0) && (() => {
            const monthly = budget.limitUsd > 0 ? budget.usedPercent : 0
            const daily =
              budget.dailyLimitUsd > 0 ? (budget.spentTodayUsd / budget.dailyLimitUsd) * 100 : 0
            const percent = Math.max(monthly, daily)
            return (
              <button
                className="badge"
                onClick={() => setView('settings')}
                title={
                  `Monthly: $${budget.spentUsd.toFixed(2)} of $${budget.limitUsd.toFixed(2)}` +
                  (budget.dailyLimitUsd > 0
                    ? ` · Daily: $${budget.spentTodayUsd.toFixed(2)} of $${budget.dailyLimitUsd.toFixed(2)}`
                    : '')
                }
                style={{
                  color: percent >= 95 ? '#f97066' : percent >= 80 ? '#fdb022' : undefined,
                  cursor: 'pointer',
                }}
              >
                {percent >= 80 ? '⚠ ' : ''}Budget {Math.round(percent)}%
              </button>
            )
          })()}
          {view !== 'workspace' && (
            <span className="badge" title="Configured AI models">
              <ChatIcon size={13} />
              {me.models.length} model{me.models.length === 1 ? '' : 's'}
            </span>
          )}
          <button
            className="icon-btn"
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
          >
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
          </button>
          <span className="user-chip" title={me.user.email}>
            <span className="avatar">{me.user.name.slice(0, 1).toUpperCase()}</span>
            <span style={{ fontSize: 12.5 }}>{me.user.name}</span>
          </span>
          <button className="icon-btn" onClick={signOut} title="Sign out" aria-label="Sign out">
            <LogoutIcon />
          </button>
        </div>
      </header>

      <main id="main-content" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {view === 'projects' && (
          <ProjectsScreen
            me={me}
            onOpen={openProject}
            onChanged={refreshMe}
            notify={notify}
          />
        )}
        {view === 'workspace' && project && (
          <WorkspaceScreen
            me={me}
            project={project}
            theme={theme}
            notify={notify}
            onBack={() => setView('projects')}
            onOpenSettings={() => setView('settings')}
            onUsageChanged={refreshMe}
          />
        )}
        {view === 'settings' && (
          <SettingsScreen me={me} theme={theme} setTheme={setTheme} notify={notify} onChanged={refreshMe} />
        )}
        {view === 'admin' && me.user.role === 'admin' && (
          <AdminScreen notify={notify} onOpenSettings={() => setView('settings')} />
        )}
        {view === 'stats' && (
          <StatsScreen me={me} theme={theme} setTheme={setTheme} notify={notify} onChanged={refreshMe} />
        )}
      </main>
      <ToastStack toasts={toasts} />
    </div>
  )
}

function ToastStack({ toasts }: { toasts: Toast[] }) {
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.kind}`}>
          {toast.message}
        </div>
      ))}
    </div>
  )
}

