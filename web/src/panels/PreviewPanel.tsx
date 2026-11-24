import { useEffect, useMemo, useRef, useState } from 'react'
import { api, relativeTime } from '../api'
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

/** A short, stable CSS path for an element the user clicked in the preview. */
function cssSelectorFor(element: Element): string {
  const idPart = (value: string) =>
    /^[a-zA-Z][\w-]*$/.test(value) ? `#${value}` : `[id="${value.replace(/"/g, '\\"')}"]`
  const parts: string[] = []
  let current: Element | null = element
  while (current && current.tagName && parts.length < 6) {
    const node: Element = current
    if (node.id) {
      parts.unshift(idPart(node.id))
      break
    }
    const testId = node.getAttribute('data-testid')
    if (testId) {
      parts.unshift(`[data-testid="${testId}"]`)
      break
    }
    const tag = node.tagName.toLowerCase()
    const parent: HTMLElement | null = node.parentElement
    if (!parent) {
      parts.unshift(tag)
      break
    }
    const sameTag: Element[] = Array.from(parent.children).filter(
      (child: Element) => child.tagName === node.tagName,
    )
    parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})` : tag)
    current = parent
  }
  return parts.join(' > ')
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

  const capturePickedElement = async (target: Element) => {
    const frame = frameRef.current
    let path = '/'
    try {
      const pathname = frame?.contentWindow?.location.pathname ?? ''
      const prefix = `/api/projects/${projectId}/preview`
      path = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || '/' : '/'
    } catch {
      path = '/'
    }
    const selector = cssSelectorFor(target)
    setPicking(false)
    setPickBusy(true)
    try {
      const data = await api<{ element: PreviewElement }>(
        `/api/projects/${projectId}/preview/element`,
        { method: 'POST', body: { path, selector } },
      )
      onPickElement?.(data.element)
      notify(`Picked ${selector}`)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not capture that element', 'err')
    } finally {
      setPickBusy(false)
    }
  }

  useEffect(() => {
    if (!picking || !frameReady) return
    const doc = frameRef.current?.contentDocument
    if (!doc) {
      notify('The preview frame cannot be inspected. Reload it and try again.', 'err')
      setPicking(false)
      return
    }
    const savedOutlines = new Map<HTMLElement, string>()
    const highlight = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (!target?.style || savedOutlines.has(target)) return
      savedOutlines.set(target, target.style.outline)
      target.style.outline = '2px solid #6ea8fe'
    }
    const unhighlight = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (!target || !savedOutlines.has(target)) return
      target.style.outline = savedOutlines.get(target) ?? ''
      savedOutlines.delete(target)
    }
    const onClick = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      const target = event.target as Element | null
      if (target) void capturePickedElement(target)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPicking(false)
    }
    doc.addEventListener('mouseover', highlight, true)
    doc.addEventListener('mouseout', unhighlight, true)
    doc.addEventListener('click', onClick, true)
    doc.addEventListener('keydown', onKey, true)
    return () => {
      doc.removeEventListener('mouseover', highlight, true)
      doc.removeEventListener('mouseout', unhighlight, true)
      doc.removeEventListener('click', onClick, true)
      doc.removeEventListener('keydown', onKey, true)
      for (const [element, outline] of savedOutlines) element.style.outline = outline
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
        {onPickElement && (
          <button
            className={`btn btn-sm ${picking ? 'btn-primary' : ''}`}
            onClick={() => setPicking((value) => !value)}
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
            onLoad={() => setFrameReady(true)}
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
