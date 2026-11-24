import { useState } from 'react'
import { ApiError, api, ensureCsrf } from '../api'
import { Logo } from '../components/Logo'
import { CheckIcon } from '../components/Icons'

export function AuthScreen({ onAuthenticated }: { onAuthenticated: () => Promise<void> | void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await ensureCsrf()
      if (mode === 'register') {
        await api('/api/auth/register', {
          method: 'POST',
          body: { email, password, name },
        })
      } else {
        await api('/api/auth/login', { method: 'POST', body: { email, password } })
      }
      await onAuthenticated()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the AD NOVA server')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-shell">
      <section className="auth-brand">
        <Logo size={46} />
        <h1>Build software with agents that actually run code.</h1>
        <p>
          AD NOVA AI CODER is a self-hosted coding environment. It plans, edits, runs commands and
          shows you the running application while it works — using local models by default, with no
          subscription and no mandatory API spend.
        </p>
        <div className="auth-features">
          {[
            'Local-first inference through Ollama; paid providers stay disabled until you set a budget.',
            'Twelve specialist agents coordinated by a manager, with file-conflict protection.',
            'Integrated terminal, live preview, git and token accounting in one workspace.',
            'Your code stays on your server. Advertising never sees project files.',
          ].map((line) => (
            <div className="auth-feature" key={line}>
              <CheckIcon size={17} />
              <span>{line}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-card">
          <h2>{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
          <p className="sub">
            {mode === 'login'
              ? 'Use the account for this AD NOVA instance.'
              : 'The first account on a new instance becomes the administrator.'}
          </p>

          {error && (
            <div className="alert" role="alert" style={{ marginBottom: 14 }}>
              {error}
            </div>
          )}

          <form onSubmit={submit}>
            {mode === 'register' && (
              <div className="field">
                <label className="label" htmlFor="name">Name</label>
                <input
                  id="name"
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="name"
                  placeholder="Ada Lovelace"
                />
              </div>
            )}
            <div className="field">
              <label className="label" htmlFor="email">Email</label>
              <input
                id="email"
                className="input"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                placeholder="you@example.com"
              />
            </div>
            <div className="field">
              <label className="label" htmlFor="password">Password</label>
              <input
                id="password"
                className="input"
                type="password"
                required
                minLength={10}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                placeholder={mode === 'register' ? 'At least 10 characters, letters and numbers' : '••••••••••'}
              />
              {mode === 'register' && (
                <p className="hint">Passwords are hashed with Argon2id. Minimum 10 characters.</p>
              )}
            </div>
            <button className="btn btn-primary" type="submit" disabled={busy} style={{ width: '100%', justifyContent: 'center' }}>
              {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create account'}
            </button>
          </form>

          <p className="auth-switch">
            {mode === 'login' ? "Don't have an account? " : 'Already have an account? '}
            <button type="button" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(null) }}>
              {mode === 'login' ? 'Create one' : 'Sign in'}
            </button>
          </p>
        </div>
      </section>
    </div>
  )
}
