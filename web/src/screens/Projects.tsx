import { useCallback, useEffect, useState } from 'react'
import { ApiError, api, relativeTime, type MeResponse, type Project } from '../api'
import { PlusIcon, RefreshIcon } from '../components/Icons'

export function ProjectsScreen({
  me,
  onOpen,
  onChanged,
  notify,
}: {
  me: MeResponse
  onOpen: (project: Project) => void
  onChanged: () => Promise<MeResponse>
  notify: (message: string, kind?: 'ok' | 'err') => void
}) {
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [template, setTemplate] = useState('static-site')
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api<{ projects: Project[] }>('/api/projects')
      setProjects(data.projects)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load projects', 'err')
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    void load()
  }, [load])

  const create = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    try {
      const data = await api<{ project: Project }>('/api/projects', {
        method: 'POST',
        body: { name, description, template },
      })
      setCreating(false)
      setName('')
      setDescription('')
      notify('Project created')
      await load()
      onOpen(data.project)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Project creation failed')
    }
  }

  const remove = async (project: Project) => {
    if (!window.confirm(`Delete "${project.name}"? The workspace is moved to the trash directory.`)) return
    try {
      await api(`/api/projects/${project.id}`, { method: 'DELETE' })
      notify('Project deleted')
      await load()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'err')
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Projects</h1>
          <p>
            {projects.length
              ? `${projects.length} project${projects.length === 1 ? '' : 's'} · ${me.models.length} model${me.models.length === 1 ? '' : 's'} available`
              : 'Create a project and describe what you want built.'}
          </p>
        </div>
        <div className="row">
          <button className="btn btn-ghost" onClick={() => void load()} title="Refresh">
            <RefreshIcon /> Refresh
          </button>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <PlusIcon /> New project
          </button>
        </div>
      </div>

      {me.models.length > 0 && !me.models.some((model) => model.available ?? model.local) && (
        <div className="alert alert-warn" style={{ marginBottom: 18 }}>
          <span>
            No model can be called yet. Cloud models unlock as soon as their provider has an API
            key; add one under Settings → Providers, or set{' '}
            <code className="mono">ADNOVA_SPEND_LIMIT_USD</code> to authorise paid inference.
          </span>
        </div>
      )}

      {loading && <div className="empty-state">Loading projects…</div>}

      {!loading && projects.length === 0 && (
        <div className="empty-state">
          <h2 style={{ marginTop: 0, color: 'var(--text)' }}>No projects yet</h2>
          <p>Start from a template, then ask the agent to build the rest.</p>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <PlusIcon /> Create your first project
          </button>
        </div>
      )}

      <div className="project-grid">
        {projects.map((project) => (
          <article
            key={project.id}
            className="card project-card"
            onClick={() => onOpen(project)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onOpen(project)
            }}
            tabIndex={0}
            role="button"
            aria-label={`Open ${project.name}`}
          >
            <div className="row-between">
              <h3>{project.name}</h3>
              <span className="badge">{project.template}</span>
            </div>
            <p>{project.description || 'No description yet.'}</p>
            <div className="meta">
              <span>Updated {relativeTime(project.updatedAt)}</span>
              <span className="spacer" />
              <span className="badge">{project.role ?? 'owner'}</span>
              <button
                className="btn btn-ghost btn-sm"
                onClick={(event) => {
                  event.stopPropagation()
                  void remove(project)
                }}
                aria-label={`Delete ${project.name}`}
              >
                Delete
              </button>
            </div>
          </article>
        ))}
      </div>

      {creating && (
        <div className="modal-backdrop" onClick={() => setCreating(false)}>
          <div className="modal card" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="new-project-title">
            <h2 id="new-project-title">New project</h2>
            <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>
              A workspace is created on disk with the selected starter files.
            </p>
            {error && <div className="alert" style={{ marginBottom: 12 }}>{error}</div>}
            <form onSubmit={create}>
              <div className="field">
                <label className="label" htmlFor="project-name">Name</label>
                <input
                  id="project-name"
                  className="input"
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Invoice dashboard"
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="project-description">Description</label>
                <textarea
                  id="project-description"
                  className="textarea"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What should this project do?"
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="project-template">Template</label>
                <select
                  id="project-template"
                  className="select"
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                >
                  {me.templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id}
                    </option>
                  ))}
                </select>
                <p className="hint">
                  Static sites preview instantly. Vite and Node templates start a real dev server.
                </p>
              </div>
              <div className="modal-actions">
                <button type="button" className="btn btn-ghost" onClick={() => setCreating(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary">
                  Create project
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
