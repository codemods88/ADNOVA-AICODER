import { useCallback, useEffect, useState } from 'react'
import { api, ensureCsrf, type MeResponse, type Project } from './api'
import { AuthScreen } from './screens/Auth'
import { ProjectsScreen } from './screens/Projects'
import { WorkspaceScreen } from './screens/Workspace'
import { AdminScreen } from './screens/Admin'
import { SettingsScreen } from './screens/Settings'
import { ChatIcon, FilesIcon, LogoutIcon, MoonIcon, ShieldIcon, SunIcon } from './components/Icons'
import { Logo } from './components/Logo'

export type Theme = 'dark' | 'light'
export type View = 'projects' | 'workspace' | 'admin' | 'settings'

interface Toast {
  id: number
  message: string
  kind: 'ok' | 'err'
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
        const data = await api<MeResponse>('/api/auth/me')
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
            </button>
          )}
          <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>
            Settings
          </button>
        </nav>
        <div className="topbar-right">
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
            onUsageChanged={refreshMe}
          />
        )}
        {view === 'settings' && (
          <SettingsScreen me={me} theme={theme} setTheme={setTheme} notify={notify} onChanged={refreshMe} />
        )}
        {view === 'admin' && me.user.role === 'admin' && (
          <AdminScreen notify={notify} />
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

export { FilesIcon, ShieldIcon }
