import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, downloadProject, uploadProjectFile, type FileEntry, type Integration } from '../api'
import {
  ArtifactIcon,
  BranchIcon,
  DownloadIcon,
  FilesIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
} from '../components/Icons'
import {
  MAX_ARTIFACT_CHARS,
  artifactKindForPath,
  artifactTitleForPath,
  isArtifactTextPath,
} from '../artifactFiles'

type Tab = 'files' | 'git' | 'search'

interface GitStatus {
  branch: string
  changes: Array<{ status: string; path: string }>
  clean: boolean
  isRepo: boolean
}

export function Explorer({
  projectId,
  refreshToken,
  activePath,
  dirtyPaths,
  onOpenFile,
  onShowDiff,
  onOpenSettings,
  onArtifactSaved,
  notify,
}: {
  projectId: string
  refreshToken: number
  activePath: string | null
  dirtyPaths: string[]
  onOpenFile: (path: string, content: string, mtime: number) => void
  onShowDiff: (path: string, diff: string) => void
  onOpenSettings: () => void
  onArtifactSaved: (artifactId: string) => void
  notify: (message: string, kind?: 'ok' | 'err') => void
}) {
  const [tab, setTab] = useState<Tab>('files')
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Array<{ file: string; line: number; text: string }>>([])
  const [searching, setSearching] = useState(false)
  const [git, setGit] = useState<GitStatus | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [committing, setCommitting] = useState(false)
  const [newPath, setNewPath] = useState<string | null>(null)
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [savingArtifact, setSavingArtifact] = useState<string | null>(null)
  const [github, setGithub] = useState<Integration | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)

  const loadTree = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api<{ entries: FileEntry[] }>(`/api/projects/${projectId}/files?depth=6`)
      setEntries(data.entries)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not list files', 'err')
    } finally {
      setLoading(false)
    }
  }, [projectId, notify])

  const loadGit = useCallback(async () => {
    try {
      setGit(await api<GitStatus>(`/api/projects/${projectId}/git/status`))
    } catch {
      setGit(null)
    }
  }, [projectId])

  const loadGithub = useCallback(async () => {
    try {
      const data = await api<{ integrations: Integration[] }>('/api/integrations')
      setGithub(data.integrations.find((integration) => integration.kind === 'github') ?? null)
    } catch {
      setGithub(null)
    }
  }, [])

  useEffect(() => {
    void loadTree()
    void loadGit()
    void loadGithub()
  }, [loadTree, loadGit, loadGithub, refreshToken])

  const visible = useMemo(() => {
    const hidden = new Set<string>()
    const out: FileEntry[] = []
    for (const entry of entries) {
      const segments = entry.path.split('/')
      let skip = false
      for (let i = 1; i < segments.length; i++) {
        const parent = segments.slice(0, i).join('/')
        if (collapsed.has(parent)) {
          skip = true
          break
        }
      }
      if (skip) {
        hidden.add(entry.path)
        continue
      }
      out.push(entry)
    }
    return out
  }, [entries, collapsed])

  const open = async (path: string) => {
    try {
      const data = await api<{ content: string; mtime: number; binary: boolean }>(
        `/api/projects/${projectId}/file?path=${encodeURIComponent(path)}`,
      )
      if (data.binary) {
        notify('Binary files cannot be opened in the editor. Use the terminal.', 'err')
        return
      }
      onOpenFile(path, data.content, data.mtime)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not open file', 'err')
    }
  }

  const saveAsArtifact = async (path: string) => {
    if (savingArtifact) return
    if (dirtyPaths.includes(path)) {
      notify(`Save ${path} before saving it as an artifact.`, 'err')
      return
    }
    setSavingArtifact(path)
    try {
      const data = await api<{ content: string; binary: boolean }>(
        `/api/projects/${projectId}/file?path=${encodeURIComponent(path)}`,
      )
      if (data.binary) throw new Error('Binary files cannot be saved as artifacts')
      if (!data.content.trim()) throw new Error('The file is empty')
      if (data.content.length > MAX_ARTIFACT_CHARS) {
        throw new Error('Files larger than 200 KB cannot be saved as artifacts')
      }
      const result = await api<{ artifact: { id: string; title: string } }>(
        `/api/projects/${projectId}/artifacts`,
        {
          method: 'POST',
          body: {
            title: artifactTitleForPath(path),
            kind: artifactKindForPath(path),
            content: data.content,
          },
        },
      )
      notify(`Saved ${result.artifact.title} to Artifacts`)
      onArtifactSaved(result.artifact.id)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save the artifact', 'err')
    } finally {
      setSavingArtifact(null)
    }
  }

  const search = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!query.trim()) return
    setSearching(true)
    try {
      const data = await api<{ matches: Array<{ file: string; line: number; text: string }> }>(
        `/api/projects/${projectId}/search?q=${encodeURIComponent(query)}`,
      )
      setMatches(data.matches)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Search failed', 'err')
    } finally {
      setSearching(false)
    }
  }

  const showDiff = async (path: string) => {
    try {
      const data = await api<{ diff: string }>(
        `/api/projects/${projectId}/git/diff?path=${encodeURIComponent(path)}`,
      )
      onShowDiff(path, data.diff || '(no unstaged changes for this file)')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Diff failed', 'err')
    }
  }

  const createFile = async (event: React.FormEvent) => {
    event.preventDefault()
    const path = newPath?.trim()
    if (!path || creatingBusy) return
    setCreatingBusy(true)
    try {
      const result = await api<{ mtime: number }>(`/api/projects/${projectId}/file`, {
        method: 'PUT',
        body: { path, content: '', createOnly: true },
      })
      await loadTree()
      onOpenFile(path, '', result.mtime)
      setNewPath(null)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create file', 'err')
    } finally {
      setCreatingBusy(false)
    }
  }

  const uploadFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (!files.length || uploading) return
    const slash = activePath?.lastIndexOf('/') ?? -1
    const targetDir = activePath && slash >= 0 ? activePath.slice(0, slash) : '.'
    setUploading(true)
    let uploaded = 0
    const failed: string[] = []
    try {
      for (const file of files) {
        try {
          await uploadProjectFile(projectId, targetDir, file)
          uploaded += 1
        } catch (err) {
          failed.push(file.name)
          notify(
            `${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`,
            'err',
          )
        }
      }
      if (uploaded) {
        await loadTree()
        notify(
          `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'} to ` +
            `${targetDir === '.' ? 'the project root' : targetDir}`,
        )
      }
      if (failed.length) {
        notify(`Could not upload ${failed.join(', ')}`, 'err')
      }
    } finally {
      setUploading(false)
    }
  }

  const downloadProjectFiles = async () => {
    if (downloading) return
    setDownloading(true)
    try {
      const blob = await downloadProject(projectId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${projectId}.tar.gz`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      notify('Project exported')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Export failed', 'err')
    } finally {
      setDownloading(false)
    }
  }

  const deleteFile = async (path: string) => {
    if (!confirm(`Are you sure you want to delete ${path}?`)) return
    try {
      await api<{ ok: boolean }>(`/api/projects/${projectId}/file`, {
        method: 'DELETE',
        body: { path },
      })
      notify('File deleted')
      await loadTree()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete file', 'err')
    }
  }

  const commit = async () => {
    if (!commitMessage.trim()) return
    setCommitting(true)
    try {
      const result = await api<{ ok: boolean; output: string }>(
        `/api/projects/${projectId}/git/commit`,
        { method: 'POST', body: { message: commitMessage } },
      )
      notify(result.ok ? 'Committed' : result.output || 'Commit failed', result.ok ? 'ok' : 'err')
      if (result.ok) {
        setCommitMessage('')
        await loadGit()
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Commit failed', 'err')
    } finally {
      setCommitting(false)
    }
  }

  return (
    <>
      <div className="side-tabs" role="tablist" aria-label="Explorer sections">
        <button role="tab" aria-selected={tab === 'files'} className={tab === 'files' ? 'active' : ''} onClick={() => setTab('files')} title="Files">
          <FilesIcon />
        </button>
        <button role="tab" aria-selected={tab === 'git'} className={tab === 'git' ? 'active' : ''} onClick={() => { setTab('git'); void loadGit() }} title="Git">
          <BranchIcon />
        </button>
        <button role="tab" aria-selected={tab === 'search'} className={tab === 'search' ? 'active' : ''} onClick={() => setTab('search')} title="Search">
          <SearchIcon />
        </button>
      </div>

      <div className="side-body">
        {tab === 'files' && (
          <>
            <div className="side-head">
              <span>Explorer</span>
              <div className="row" style={{ gap: 2 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => void loadTree()} title="Refresh files" aria-label="Refresh files">
                  <RefreshIcon size={13} />
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  title={
                    downloading
                      ? 'Exporting project…'
                      : 'Download project as tar.gz'
                  }
                  aria-label="Download project"
                  disabled={downloading}
                  onClick={() => void downloadProjectFiles()}
                >
                  <DownloadIcon size={13} />
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  title={
                    uploading
                      ? 'Uploading…'
                      : `Upload files to ${activePath?.includes('/') ? activePath.slice(0, activePath.lastIndexOf('/')) : 'the project root'}`
                  }
                  aria-label="Upload files"
                  disabled={uploading}
                  onClick={() => uploadInputRef.current?.click()}
                >
                  <UploadIcon size={13} />
                </button>
                <input
                  ref={uploadInputRef}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  aria-label="Choose files to upload"
                  onChange={(event) => void uploadFiles(event)}
                />
                <button
                  className="btn btn-ghost btn-sm"
                  title="New file"
                  aria-label="New file"
                  onClick={() => setNewPath('')}
                >
                  +
                </button>
              </div>
            </div>
            {newPath !== null && (
              <form className="stack" style={{ padding: 10, gap: 6 }} onSubmit={createFile}>
                <input
                  className="input"
                  value={newPath}
                  onChange={(event) => setNewPath(event.target.value)}
                  placeholder="Path (e.g. src/app.ts)"
                  aria-label="New file path"
                  autoFocus
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setNewPath(null)
                  }}
                />
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn btn-sm btn-primary" type="submit" disabled={!newPath.trim() || creatingBusy}>
                    {creatingBusy ? 'Creating…' : 'Create'}
                  </button>
                  <button className="btn btn-sm" type="button" onClick={() => setNewPath(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {loading && <div style={{ padding: 12 }} className="dim">Loading…</div>}
            {!loading && visible.length === 0 && (
              <div style={{ padding: 12 }} className="dim">This project has no files yet.</div>
            )}
            <div className="tree">
              {visible.map((entry) => {
                const depth = entry.path.split('/').length - 1
                const name = entry.path.split('/').pop() ?? entry.path
                const isDirty = dirtyPaths.includes(entry.path)
                if (entry.type === 'dir') {
                  const isCollapsed = collapsed.has(entry.path)
                  return (
                    <button
                      key={entry.path}
                      className="tree-item"
                      style={{ paddingLeft: 8 + depth * 12 }}
                      onClick={() =>
                        setCollapsed((current) => {
                          const next = new Set(current)
                          if (next.has(entry.path)) next.delete(entry.path)
                          else next.add(entry.path)
                          return next
                        })
                      }
                      aria-expanded={!isCollapsed}
                      title={entry.path}
                    >
                      <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                      <span className="truncate">{name}/</span>
                    </button>
                  )
                }
                return (
                  <div className="tree-row" key={entry.path}>
                    <button
                      className={`tree-item ${activePath === entry.path ? 'active' : ''}`}
                      style={{ paddingLeft: 8 + depth * 12 }}
                      onClick={() => void open(entry.path)}
                      title={entry.path}
                    >
                      <span aria-hidden="true" style={{ opacity: 0.6 }}>·</span>
                      <span className="truncate">{name}</span>
                      {isDirty && <span className="dot" aria-label="unsaved changes" />}
                    </button>
                    {isArtifactTextPath(entry.path) && (
                      <button
                        className="tree-action"
                        title={`Save ${entry.path} as an artifact`}
                        aria-label={`Save ${entry.path} as an artifact`}
                        aria-busy={savingArtifact === entry.path}
                        disabled={savingArtifact !== null}
                        onClick={() => void saveAsArtifact(entry.path)}
                      >
                        <ArtifactIcon size={12} />
                      </button>
                    )}
                    {entry.type === 'file' && (
                      <button
                        className="tree-action"
                        title={`Delete ${entry.path}`}
                        aria-label={`Delete ${entry.path}`}
                        onClick={() => void deleteFile(entry.path)}
                      >
                        <TrashIcon size={12} />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}

        {tab === 'git' && (
          <>
            <div className="side-head">
              <span>Git</span>
              <button className="btn btn-ghost btn-sm" onClick={() => void loadGit()} aria-label="Refresh git status">
                <RefreshIcon size={13} />
              </button>
            </div>
            <div style={{ padding: 10 }} className="stack">
              <div className="row-between">
                <span className="dim" style={{ fontSize: 12.5 }}>GitHub account</span>
                {github ? (
                  <span className="badge badge-ok">@{github.account ?? 'connected'}</span>
                ) : (
                  <span className="badge">not connected</span>
                )}
              </div>
              <div className="row-between">
                <span className="hint" style={{ margin: 0 }}>
                  Lets the agent use GitHub tools for this account.
                </span>
                <button className="btn btn-sm" onClick={onOpenSettings}>
                  {github ? 'Manage' : 'Connect GitHub'}
                </button>
              </div>
              <div style={{ borderTop: '1px solid var(--border)' }} />
              {!git?.isRepo && (
                <div className="stack">
                  <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>
                    This workspace is not a git repository yet.
                  </p>
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      try {
                        await api(`/api/projects/${projectId}/git/init`, { method: 'POST', body: {} })
                        await loadGit()
                        notify('Git repository initialised')
                      } catch (err) {
                        notify(err instanceof Error ? err.message : 'git init failed', 'err')
                      }
                    }}
                  >
                    Initialise repository
                  </button>
                </div>
              )}
              {git?.isRepo && (
                <>
                  <div className="row-between">
                    <span className="badge badge-accent">{git.branch}</span>
                    <span className="dim" style={{ fontSize: 11.5 }}>
                      {git.changes.length} change{git.changes.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="list-reset">
                    {git.changes.map((change) => (
                      <button
                        key={change.path}
                        className="tree-item"
                        onClick={() => void showDiff(change.path)}
                        title={`View diff for ${change.path}`}
                      >
                        <span style={{ width: 16, color: 'var(--warn)', fontFamily: 'var(--font-mono)' }}>
                          {change.status.slice(0, 1)}
                        </span>
                        <span className="truncate">{change.path}</span>
                      </button>
                    ))}
                    {git.clean && <p className="dim" style={{ fontSize: 12.5 }}>Working tree clean.</p>}
                  </div>
                  <textarea
                    className="textarea"
                    placeholder="Commit message"
                    value={commitMessage}
                    onChange={(event) => setCommitMessage(event.target.value)}
                    style={{ minHeight: 56 }}
                    aria-label="Commit message"
                  />
                  <button className="btn btn-sm" disabled={!commitMessage.trim() || committing} onClick={() => void commit()}>
                    {committing ? 'Committing…' : 'Commit all changes'}
                  </button>
                </>
              )}
            </div>
          </>
        )}

        {tab === 'search' && (
          <>
            <div className="side-head"><span>Search</span></div>
            <div style={{ padding: 10 }} className="stack">
              <form className="row" onSubmit={search}>
                <input
                  className="input"
                  placeholder="Search file contents"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  aria-label="Search query"
                />
                <button className="btn btn-sm" type="submit" disabled={searching}>
                  {searching ? '…' : 'Go'}
                </button>
              </form>
              <div className="list-reset">
                {matches.map((match) => (
                  <button
                    key={`${match.file}:${match.line}:${match.text.slice(0, 12)}`}
                    className="tree-item"
                    style={{ display: 'block', padding: '6px 8px' }}
                    onClick={() => void open(match.file)}
                    title={`${match.file}:${match.line}`}
                  >
                    <div className="truncate" style={{ color: 'var(--accent)' }}>{match.file}:{match.line}</div>
                    <div className="truncate" style={{ color: 'var(--muted)', fontSize: 11.5 }}>{match.text}</div>
                  </button>
                ))}
                {!matches.length && <p className="dim" style={{ fontSize: 12.5 }}>No results yet.</p>}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  )
}
