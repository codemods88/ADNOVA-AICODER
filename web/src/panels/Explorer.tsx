import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, type FileEntry } from '../api'
import { BranchIcon, FilesIcon, RefreshIcon, SearchIcon } from '../components/Icons'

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
  notify,
}: {
  projectId: string
  refreshToken: number
  activePath: string | null
  dirtyPaths: string[]
  onOpenFile: (path: string, content: string, mtime: number) => void
  onShowDiff: (path: string, diff: string) => void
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
  const [creating, setCreating] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [creatingBusy, setCreatingBusy] = useState(false)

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

  useEffect(() => {
    void loadTree()
    void loadGit()
  }, [loadTree, loadGit, refreshToken])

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
    const path = newPath.trim()
    if (!path || creatingBusy) return
    setCreatingBusy(true)
    try {
      await api(`/api/projects/${projectId}/file`, {
        method: 'PUT',
        body: { path, content: '' },
      })
      await loadTree()
      await open(path)
      setNewPath('')
      setCreating(false)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create file', 'err')
    } finally {
      setCreatingBusy(false)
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
                  title="New file"
                  aria-label="New file"
                  onClick={() => setCreating(true)}
                >
                  +
                </button>
              </div>
            </div>
            {creating && (
              <form className="stack" style={{ padding: 10, gap: 6 }} onSubmit={createFile}>
                <input
                  className="input"
                  value={newPath}
                  onChange={(event) => setNewPath(event.target.value)}
                  placeholder="Path (e.g. src/app.ts)"
                  aria-label="New file path"
                  autoFocus
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setCreating(false)
                      setNewPath('')
                    }
                  }}
                />
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn btn-sm btn-primary" type="submit" disabled={!newPath.trim() || creatingBusy}>
                    {creatingBusy ? 'Creating…' : 'Create'}
                  </button>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => {
                      setCreating(false)
                      setNewPath('')
                    }}
                  >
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
                  <button
                    key={entry.path}
                    className={`tree-item ${activePath === entry.path ? 'active' : ''}`}
                    style={{ paddingLeft: 8 + depth * 12 }}
                    onClick={() => void open(entry.path)}
                    title={entry.path}
                  >
                    <span aria-hidden="true" style={{ opacity: 0.6 }}>·</span>
                    <span className="truncate">{name}</span>
                    {isDirty && <span className="dot" aria-label="unsaved changes" />}
                  </button>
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
