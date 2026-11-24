import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { EyeIcon, PlayIcon, RefreshIcon, StopIcon } from '../components/Icons'

export interface PreviewState {
  projectId: string
  port: number
  url: string
  command: string
  status: 'starting' | 'running' | 'stopped' | 'failed'
  logs: string[]
  startedAt: number
  error?: string
}

export function PreviewPanel({
  projectId,
  notify,
  refreshSignal,
}: {
  projectId: string
  notify: (message: string, kind?: 'ok' | 'err') => void
  refreshSignal: number
}) {
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [busy, setBusy] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [viewport, setViewport] = useState<'fill' | 'tablet' | 'phone'>('fill')

  useEffect(() => {
    let cancelled = false
    api<{ preview: PreviewState | null }>(`/api/projects/${projectId}/preview`)
      .then((data) => {
        if (!cancelled) setPreview(data.preview)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId, refreshSignal])

  useEffect(() => {
    if (preview?.status !== 'running') return
    setNonce((value) => value + 1)
  }, [refreshSignal, preview?.status])

  const start = async () => {
    setBusy(true)
    try {
      const data = await api<{ preview: PreviewState }>(
        `/api/projects/${projectId}/preview/start`,
        { method: 'POST', body: {} },
      )
      setPreview(data.preview)
      if (data.preview.status === 'running') {
        setNonce((value) => value + 1)
        notify(`Preview running on the ${data.preview.command} server`)
      } else {
        notify(data.preview.error ?? 'Preview failed to start', 'err')
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Preview failed to start', 'err')
    } finally {
      setBusy(false)
    }
  }

  const stop = async () => {
    setBusy(true)
    try {
      const data = await api<{ preview: PreviewState | null }>(
        `/api/projects/${projectId}/preview/stop`,
        { method: 'POST', body: {} },
      )
      setPreview(data.preview)
      notify('Preview stopped')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not stop the preview', 'err')
    } finally {
      setBusy(false)
    }
  }

  const src = useMemo(
    () => `/api/projects/${projectId}/preview/?_adnova=${nonce}`,
    [projectId, nonce],
  )

  return (
    <div className="preview-wrap">
      <div className="preview-toolbar">
        <button className="btn btn-sm btn-primary" onClick={() => void start()} disabled={busy}>
          <PlayIcon size={13} /> {preview?.status === 'running' ? 'Restart' : 'Start preview'}
        </button>
        <button className="btn btn-sm" onClick={() => void stop()} disabled={busy || preview?.status !== 'running'}>
          <StopIcon size={13} /> Stop
        </button>
        <button
          className="btn btn-sm"
          onClick={() => setNonce((value) => value + 1)}
          disabled={preview?.status !== 'running'}
          title="Reload the preview"
        >
          <RefreshIcon size={13} />
        </button>
        <span className="preview-url" title={preview ? `127.0.0.1:${preview.port}` : ''}>
          {preview?.status === 'running'
            ? `/api/projects/${projectId}/preview/ · port ${preview.port} · ${preview.command}`
            : preview?.status === 'failed'
              ? 'Preview failed'
              : 'Preview stopped'}
        </span>
        <select
          className="select"
          style={{ width: 'auto', padding: '4px 6px', fontSize: 11.5 }}
          value={viewport}
          onChange={(event) => setViewport(event.target.value as typeof viewport)}
          aria-label="Preview viewport"
        >
          <option value="fill">Responsive</option>
          <option value="tablet">Tablet 768</option>
          <option value="phone">Phone 390</option>
        </select>
      </div>

      {preview?.error && (
        <div className="alert" style={{ margin: 10 }}>
          <div>
            <strong>Preview error</strong>
            <div className="mono" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{preview.error}</div>
          </div>
        </div>
      )}

      <div className="preview-frame-shell">
        {preview?.status === 'running' ? (
          <iframe
            key={src}
            src={src}
            title="Live application preview"
            style={viewport === 'fill' ? undefined : { width: viewport === 'tablet' ? 768 : 390, maxWidth: '100%' }}
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals"
          />
        ) : (
          <div className="editor-empty">
            <EyeIcon size={26} />
            <h2>Live preview</h2>
            <p style={{ maxWidth: 420, margin: 0 }}>
              Start the preview to run this project&apos;s dev server on an isolated loopback port and
              view it here. The port is never exposed publicly.
            </p>
            <button className="btn btn-primary" onClick={() => void start()} disabled={busy}>
              <PlayIcon size={14} /> Start preview
            </button>
          </div>
        )}
      </div>

      {preview?.logs?.length ? (
        <div className="preview-logs" aria-label="Preview server logs">
          {preview.logs.slice(-24).map((line, index) => (
            <div key={index} style={{ color: /error|fail/i.test(line) ? 'var(--err)' : undefined }}>
              {line}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
