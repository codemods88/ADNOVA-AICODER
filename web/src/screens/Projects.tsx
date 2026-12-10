import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  api,
  importProjectArchive,
  importProjectFromGit,
  relativeTime,
  type MeResponse,
  type Project,
} from '../api'
import { PlusIcon, RefreshIcon, UploadIcon } from '../components/Icons'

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
  const [importing, setImporting] = useState(false)
  const [importTab, setImportTab] = useState<'zip' | 'git'>('zip')
  const [importError, setImportError] = useState<string | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [importName, setImportName] = useState('')
  const [importDescription, setImportDescription] = useState('')
  const [importUrl, setImportUrl] = useState('')
  const [archive, setArchive] = useState<File | null>(null)
  const archiveInputRef = useRef<HTMLInputElement | null>(null)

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

  const resetImportForm = () => {
    setImportName('')
    setImportDescription('')
    setImportUrl('')
    setArchive(null)
    setImportError(null)
    if (archiveInputRef.current) archiveInputRef.current.value = ''
  }

  const finishImport = async (project: Project, message: string) => {
    setImporting(false)
    resetImportForm()
    notify(message)
    await load()
    onOpen(project)
  }

  const submitImportArchive = async (event: React.FormEvent) => {
    event.preventDefault()
    setImportError(null)
    if (!archive) {
      setImportError('Choose a .zip archive of your project first')
      return
    }
    setImportBusy(true)
    try {
      const data = await importProjectArchive(archive, {
        name: importName || undefined,
        description: importDescription || undefined,
      })
      await finishImport(data.project, 'Project imported')
    } catch (err) {
      setImportError(err instanceof ApiError ? err.message : 'Import failed')
    } finally {
      setImportBusy(false)
    }
  }

  const submitImportGit = async (event: React.FormEvent) => {
    event.preventDefault()
    setImportError(null)
    if (!importUrl.trim()) {
      setImportError('Paste the repository clone URL first')
      return
    }
    setImportBusy(true)
    try {
      const data = await importProjectFromGit(importUrl.trim(), {
        name: importName || undefined,
        description: importDescription || undefined,
      })
      await finishImport(data.project, 'Project imported from Git')
    } catch (err) {
      setImportError(err instanceof ApiError ? err.message : 'Import failed')
    } finally {
      setImportBusy(false)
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
          <button
            className="btn btn-ghost"
            onClick={() => {
              resetImportForm()
              setImporting(true)
            }}
            title="Import an existing project from a ZIP archive or Git repository"
          >
            <UploadIcon /> Import project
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

      {importing && (
        <div className="modal-backdrop" onClick={() => !importBusy && setImporting(false)}>
          <div
            className="modal card"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="import-project-title"
          >
            <h2 id="import-project-title">Import project</h2>
            <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>
              Bring in a project you are already working on and let the agent continue where you left off.
            </p>
            <div className="side-tabs" role="tablist" aria-label="Import source" style={{ marginBottom: 14 }}>
              <button
                type="button"
                role="tab"
                aria-selected={importTab === 'zip'}
                className={importTab === 'zip' ? 'active' : ''}
                onClick={() => setImportTab('zip')}
                style={{ fontSize: 12.5, padding: '7px 0' }}
              >
                Upload ZIP
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={importTab === 'git'}
                className={importTab === 'git' ? 'active' : ''}
                onClick={() => setImportTab('git')}
                style={{ fontSize: 12.5, padding: '7px 0' }}
              >
                Clone from Git
              </button>
            </div>
            {importError && <div className="alert" style={{ marginBottom: 12 }}>{importError}</div>}

            {importTab === 'zip' ? (
              <form onSubmit={submitImportArchive}>
                <div className="field">
                  <label className="label" htmlFor="import-archive">Project archive (.zip)</label>
                  <input
                    id="import-archive"
                    ref={archiveInputRef}
                    className="input"
                    type="file"
                    accept=".zip,application/zip"
                    required
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null
                      setArchive(file)
                      if (file && !importName) {
                        setImportName(file.name.replace(/\.zip$/i, '').slice(0, 80))
                      }
                    }}
                  />
                  <p className="hint">
                    Zip your project folder (up to 150 MB). <code className="mono">node_modules</code> is skipped
                    automatically; dependencies are reinstalled later. Files inside a single top-level folder are
                    placed at the workspace root.
                  </p>
                </div>
                <div className="field">
                  <label className="label" htmlFor="import-name">Name</label>
                  <input
                    id="import-name"
                    className="input"
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                    placeholder="Defaults to the archive name"
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="import-description">Description</label>
                  <textarea
                    id="import-description"
                    className="textarea"
                    value={importDescription}
                    onChange={(e) => setImportDescription(e.target.value)}
                    placeholder="What is this project?"
                  />
                </div>
                <div className="modal-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setImporting(false)} disabled={importBusy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={importBusy}>
                    {importBusy ? 'Importing…' : 'Import project'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={submitImportGit}>
                <div className="field">
                  <label className="label" htmlFor="import-url">Repository URL</label>
                  <input
                    id="import-url"
                    className="input"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    placeholder="https://github.com/you/your-project.git"
                    autoFocus
                  />
                  <p className="hint">
                    Works with https, ssh or git@ URLs. For private repositories, embed a token in the URL — it is
                    used only for the clone and never stored.
                  </p>
                </div>
                <div className="field">
                  <label className="label" htmlFor="import-git-name">Name</label>
                  <input
                    id="import-git-name"
                    className="input"
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                    placeholder="Defaults to the repository name"
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="import-git-description">Description</label>
                  <textarea
                    id="import-git-description"
                    className="textarea"
                    value={importDescription}
                    onChange={(e) => setImportDescription(e.target.value)}
                    placeholder="What is this project?"
                  />
                </div>
                <div className="modal-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setImporting(false)} disabled={importBusy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={importBusy}>
                    {importBusy ? 'Cloning…' : 'Import project'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
