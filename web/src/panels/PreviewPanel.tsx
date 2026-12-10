import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, relativeTime } from '../api'
import { EyeIcon, PlayIcon, RefreshIcon, StopIcon } from '../components/Icons'
import {
  isPreviewPickCancelled,
  parsePreviewPick,
  PreviewPickGate,
  type PreviewPick,
} from '../previewPicker'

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

interface ScreenshotInfo {
  name: string
  bytes: number
  capturedAt: number
  url: string
}

export interface PreviewElement {
  selector: string
  tag: string
  text: string
  rect: { x: number; y: number; width: number; height: number }
  styles: Record<string, string>
  screenshotUrl: string
}

export function PreviewPanel({
  projectId,
  notify,
  refreshSignal,
  onPickElement,
}: {
  projectId: string
  notify: (message: string, kind?: 'ok' | 'err') => void
  refreshSignal: number
  onPickElement?: (element: PreviewElement) => void
}) {
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [busy, setBusy] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [viewport, setViewport] = useState<'fill' | 'tablet' | 'phone'>('fill')
  const [captures, setCaptures] = useState<ScreenshotInfo[]>([])
  const [picking, setPicking] = useState(false)
  const [pickBusy, setPickBusy] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const pickGate = useRef(new PreviewPickGate()).current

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

  // Captures the agent made while checking the page; refreshed when a run ends.
  useEffect(() => {
    let cancelled = false
    api<{ screenshots: ScreenshotInfo[] }>(`/api/projects/${projectId}/screenshots`)
      .then((data) => {
        if (!cancelled) setCaptures(data.screenshots)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId, refreshSignal])

  const capturePickedElement = useCallback(
    async (picked: PreviewPick) => {
      // The preview is untrusted project code. Only the first message from an
      // active pick may start a capture; repeated or background messages are
      // ignored even if they arrive before React has re-rendered.
      if (!pickGate.take()) return
      setPicking(false)
      setPickBusy(true)
      try {
        const data = await api<{ element: PreviewElement }>(
          `/api/projects/${projectId}/preview/element`,
          {
            method: 'POST',
            body: {
              path: picked.path,
              selector: picked.selector,
              // Client-reported details let the server fall back to a
              // screenshot-less capture when Chromium is not installed.
              tag: picked.tag,
              text: picked.text,
              rect: picked.rect,
              styles: picked.styles,
            },
          },
        )
        onPickElement?.(data.element)
        notify(`Picked ${picked.selector}`)
      } catch (err) {
        notify(err instanceof Error ? err.message : 'Could not capture that element', 'err')
      } finally {
        pickGate.finish()
        setPickBusy(false)
      }
    },
    [projectId, notify, onPickElement, pickGate],
  )

  // The preview is sandboxed without allow-same-origin, so its DOM is not
  // readable here. The injected picker script reports clicks and paths back.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return
      const picked = parsePreviewPick(event.data)
      if (picked) {
        void capturePickedElement(picked)
      } else if (isPreviewPickCancelled(event.data)) {
        pickGate.deactivate()
        setPicking(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [capturePickedElement])

  useEffect(() => {
    const frame = frameRef.current?.contentWindow
    if (!frame || !frameReady) return
    frame.postMessage({ type: 'adnova:preview-pick', active: picking }, '*')
  }, [picking, frameReady, nonce])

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

  const src = useMemo(() => {
    const base = preview?.url || `/api/projects/${projectId}/preview/`
    return `${base}${base.includes('?') ? '&' : '?'}_adnova=${nonce}`
  }, [preview?.url, projectId, nonce])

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
        {onPickElement && (
          <button
            className={`btn btn-sm ${picking ? 'btn-primary' : ''}`}
            onClick={() => {
              if (picking) {
                pickGate.deactivate()
                setPicking(false)
              } else {
                pickGate.activate()
                setPicking(true)
              }
            }}
            disabled={preview?.status !== 'running' || pickBusy || !frameReady}
            title="Click an element in the preview to send its selector, styles and a cropped capture to the chat"
          >
            {picking ? 'Click an element…' : pickBusy ? 'Capturing…' : 'Pick element'}
          </button>
        )}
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
        {picking && <div className="preview-pick-hint">Click an element in the page to send it to the chat · Esc cancels</div>}
        {preview?.status === 'running' ? (
          <iframe
            key={src}
            ref={frameRef}
            src={src}
            title="Live application preview"
            onLoad={() => {
              setFrameReady(true)
              // Re-send after a reload; the frame may have missed the effect.
              frameRef.current?.contentWindow?.postMessage(
                { type: 'adnova:preview-pick', active: picking },
                '*',
              )
            }}
            style={viewport === 'fill' ? undefined : { width: viewport === 'tablet' ? 768 : 390, maxWidth: '100%' }}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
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

      {captures[0] && (
        <div className="preview-capture" aria-label="Latest agent capture">
          <div className="row-between">
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              Agent capture · {relativeTime(captures[0].capturedAt)} ·{' '}
              {Math.max(1, Math.round(captures[0].bytes / 1024))} KB
            </span>
            <a
              className="btn btn-ghost btn-sm"
              href={captures[0].url}
              target="_blank"
              rel="noreferrer"
            >
              Open full size
            </a>
          </div>
          <a href={captures[0].url} target="_blank" rel="noreferrer" title="Open the full-size capture">
            <img src={captures[0].url} alt="Latest agent preview capture" />
          </a>
        </div>
      )}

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
