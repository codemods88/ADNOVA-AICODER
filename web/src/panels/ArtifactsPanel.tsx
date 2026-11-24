import { useCallback, useEffect, useState } from 'react'
import { api, relativeTime, type Artifact, type ArtifactSummary } from '../api'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Small Markdown subset for artifact previews. HTML is escaped before any
 * markup is added, so agent output can never inject elements or scripts.
 */
function renderMarkdown(source: string): string {
  return source
    .split(/```/)
    .map((block, index) => {
      if (index % 2 === 1) {
        const [firstLine, ...rest] = block.split('\n')
        const lang = /^[a-zA-Z0-9_+-]*$/.test(firstLine.trim()) ? firstLine.trim() : ''
        return `<pre class="artifact-code"><code>${escapeHtml(lang ? rest.join('\n') : block)}</code></pre>`
      }
      return escapeHtml(block)
        .replace(/^### (.*)$/gm, '<h4>$1</h4>')
        .replace(/^## (.*)$/gm, '<h3>$1</h3>')
        .replace(/^# (.*)$/gm, '<h2>$1</h2>')
        .replace(/^\s*[-*] (.*)$/gm, '<div class="artifact-li">• $1</div>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\n{2,}/g, '</p><p>')
        .replace(/\n/g, '<br/>')
    })
    .join('')
}

/** Splits one CSV/TSV row, keeping separators that sit inside quotes. */
function splitRow(line: string, separator: string): string[] {
  const cells: string[] = []
  let value = ''
  let quoted = false
  for (const char of line) {
    if (char === '"') quoted = !quoted
    else if (char === separator && !quoted) {
      cells.push(value.trim())
      value = ''
    } else value += char
  }
  cells.push(value.trim())
  return cells
}

function TableView({ content }: { content: string }) {
  const lines = content.trim().split('\n').filter(Boolean).slice(0, 200)
  if (!lines.length) return <p className="dim">This table is empty.</p>
  const separator = lines[0].includes('\t') ? '\t' : ','
  const rows = lines.map((line) => splitRow(line, separator))
  const [header, ...body] = rows
  return (
    <table className="table artifact-table">
      <thead>
        <tr>{header.map((cell, index) => <th key={index}>{cell}</th>)}</tr>
      </thead>
      <tbody>
        {body.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function ArtifactsPanel({
  projectId,
  notify,
}: {
  projectId: string
  notify: (message: string, kind?: 'ok' | 'err') => void
}) {
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selected, setSelected] = useState<Artifact | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api<{ artifacts: ArtifactSummary[] }>(`/api/projects/${projectId}/artifacts`)
      setArtifacts(data.artifacts)
      setSelectedId((current) =>
        data.artifacts.some((item) => item.id === current) ? current : (data.artifacts[0]?.id ?? null),
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load artifacts', 'err')
    } finally {
      setLoading(false)
    }
  }, [notify, projectId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!selectedId) {
      setSelected(null)
      return
    }
    let cancelled = false
    api<{ artifact: Artifact }>(`/api/artifacts/${selectedId}`)
      .then((data) => {
        if (!cancelled) setSelected(data.artifact)
      })
      .catch((err: unknown) => {
        if (!cancelled) notify(err instanceof Error ? err.message : 'Could not open the artifact', 'err')
      })
    return () => {
      cancelled = true
    }
  }, [selectedId, notify])

  const remove = async (artifact: { id: string; title: string }) => {
    if (!window.confirm(`Delete the artifact "${artifact.title}"? This cannot be undone.`)) return
    try {
      await api(`/api/artifacts/${artifact.id}`, { method: 'DELETE' })
      notify('Artifact deleted')
      await load()
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not delete the artifact', 'err')
    }
  }

  const download = (artifact: Artifact) => {
    const extension = artifact.kind === 'table' ? 'csv' : 'md'
    const blob = new Blob([artifact.content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${artifact.title.replace(/[^\w.-]+/g, '-')}.${extension}`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="artifact-panel">
      <div className="artifact-list">
        <div className="row-between" style={{ padding: '6px 8px' }}>
          <span className="hint">{artifacts.length} artifact{artifacts.length === 1 ? '' : 's'}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => void load()}>Refresh</button>
        </div>
        {loading && <p className="hint" style={{ padding: '0 8px' }}>Loading…</p>}
        {!loading && artifacts.length === 0 && (
          <p className="hint" style={{ padding: '0 8px' }}>
            Ask the agent to produce a document or table and it appears here.
          </p>
        )}
        {artifacts.map((artifact) => (
          <button
            key={artifact.id}
            className={`artifact-item ${selectedId === artifact.id ? 'active' : ''}`}
            onClick={() => setSelectedId(artifact.id)}
          >
            <span className="artifact-title">{artifact.title}</span>
            <span className="hint">
              {artifact.kind} · {relativeTime(artifact.created_at)}
            </span>
          </button>
        ))}
      </div>
      <div className="artifact-view">
        {selected ? (
          <>
            <div className="row-between artifact-header">
              <div>
                <strong>{selected.title}</strong>
                <div className="hint">{relativeTime(selected.updated_at)} · {selected.content.length.toLocaleString()} characters</div>
              </div>
              <div className="row">
                <button className="btn btn-sm" onClick={() => void navigator.clipboard?.writeText(selected.content)}>
                  Copy
                </button>
                <button className="btn btn-sm" onClick={() => download(selected)}>Download</button>
                <button className="btn btn-sm" onClick={() => void remove(selected)}>Delete</button>
              </div>
            </div>
            <div className="artifact-body">
              {selected.kind === 'table' ? (
                <TableView content={selected.content} />
              ) : (
                <div
                  className="artifact-doc"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(selected.content) }}
                />
              )}
            </div>
          </>
        ) : (
          <div className="editor-empty" style={{ padding: 24 }}>
            <p>No artifact selected.</p>
          </div>
        )}
      </div>
    </div>
  )
}
