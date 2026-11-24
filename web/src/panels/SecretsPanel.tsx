import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, relativeTime, type ProjectSecret } from '../api'

/**
 * Project secrets are add-only from the client's point of view: the API returns
 * names and timestamps, never values, so a stored secret can only be replaced
 * or deleted here.
 */
export function SecretsPanel({
  projectId,
  notify,
}: {
  projectId: string
  notify: (message: string, kind?: 'ok' | 'err') => void
}) {
  const [secrets, setSecrets] = useState<ProjectSecret[]>([])
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const data = await api<{ secrets: ProjectSecret[] }>(`/api/projects/${projectId}/secrets`)
      setSecrets(data.secrets)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load secrets')
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await api(`/api/projects/${projectId}/secrets/${encodeURIComponent(name.trim())}`, {
        method: 'PUT',
        body: { value },
      })
      setName('')
      setValue('')
      notify('Secret saved')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the secret')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (secretName: string) => {
    if (!window.confirm(`Delete the secret ${secretName}?`)) return
    try {
      await api(`/api/projects/${projectId}/secrets/${encodeURIComponent(secretName)}`, {
        method: 'DELETE',
      })
      notify(`Deleted ${secretName}`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the secret')
    }
  }

  return (
    <div className="log-view">
      <p className="hint" style={{ marginTop: 0 }}>
        Values are encrypted at rest and injected as environment variables into agent commands, the
        terminal and the preview dev server. They are redacted from logs and tool output.
      </p>
      <form className="row" onSubmit={save} style={{ gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <input
          className="input"
          style={{ width: 180 }}
          placeholder="API_TOKEN"
          value={name}
          onChange={(event) => setName(event.target.value.toUpperCase())}
          aria-label="Secret name"
        />
        <input
          className="input"
          style={{ width: 240 }}
          placeholder="value"
          type="password"
          autoComplete="off"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-label="Secret value"
        />
        <button className="btn btn-sm" type="submit" disabled={busy || !name.trim() || !value}>
          Save secret
        </button>
      </form>
      {error && <p className="log-line err">{error}</p>}
      {secrets.length === 0 ? (
        <span className="dim">No secrets stored for this project yet.</span>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Updated</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {secrets.map((secret) => (
              <tr key={secret.name}>
                <td>
                  <code>{secret.name}</code>
                </td>
                <td className="dim">{relativeTime(secret.updatedAt)}</td>
                <td>
                  <button className="btn btn-ghost btn-sm" onClick={() => void remove(secret.name)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
