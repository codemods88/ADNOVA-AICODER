import { useEffect, useState } from 'react'
import { api, ApiError } from '../api'

interface ReviewHunk {
  index: number
  header: string
  lines: string[]
  added: number
  removed: number
}

interface ReviewFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  hash: string
  hunks: ReviewHunk[]
}

/**
 * Cumulative diff of one agent run, with each hunk kept or reverted. Reviewing
 * uses the checkpoint taken when the run started, so rejecting a hunk restores
 * the file content from before the run.
 */
export function ChangeReview({
  runId,
  onClose,
  notify,
}: {
  runId: string
  onClose: () => void
  notify: (message: string, kind?: 'ok' | 'err') => void
}) {
  const [files, setFiles] = useState<ReviewFile[]>([])
  const [accepted, setAccepted] = useState<Record<string, boolean[]>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    api<{ available: boolean; reason?: string; files: ReviewFile[] }>(`/api/runs/${runId}/review`)
      .then((data) => {
        if (cancelled) return
        if (!data.available) {
          setError(data.reason ?? 'No review is available for this run.')
          return
        }
        setFiles(data.files)
        setAccepted(Object.fromEntries(data.files.map((file) => [file.path, file.hunks.map(() => true)])))
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the review')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [runId])

  const toggle = (path: string, index: number) => {
    setAccepted((current) => ({
      ...current,
      [path]: (current[path] ?? []).map((value, position) => (position === index ? !value : value)),
    }))
  }

  const setAll = (path: string, value: boolean) => {
    setAccepted((current) => ({
      ...current,
      [path]: (current[path] ?? []).map(() => value),
    }))
  }

  const submit = async () => {
    setSaving(true)
    setError('')
    try {
      const result = await api<{ kept: number; reverted: number; remaining: number }>(
        `/api/runs/${runId}/review`,
        {
          method: 'POST',
          body: {
            files: files.map((file) => ({
              path: file.path,
              hash: file.hash,
              accepted: (accepted[file.path] ?? [])
                .map((value, index) => (value ? index : -1))
                .filter((index) => index >= 0),
            })),
          },
        },
      )
      notify(
        result.remaining
          ? `Kept ${result.kept} hunk(s), reverted ${result.reverted}. ${result.remaining} file(s) still unreviewed.`
          : `Kept ${result.kept} hunk(s), reverted ${result.reverted}.`,
      )
      onClose()
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? 'A file changed while you were reviewing. Close and open the review again.'
          : err instanceof Error
            ? err.message
            : 'Could not apply the review',
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="review-overlay" role="dialog" aria-modal="true" aria-label="Review this run's changes">
      <div className="review-dialog">
        <div className="row-between" style={{ marginBottom: 8 }}>
          <div>
            <strong>Review changes</strong>
            <p className="dim" style={{ margin: '2px 0 0', fontSize: 12 }}>
              Keep or revert each hunk. Reverted hunks are restored from the checkpoint taken when the run started.
            </p>
          </div>
          <button className="btn btn-sm" onClick={onClose}>Close</button>
        </div>

        {loading && <p className="dim">Loading the run's diff…</p>}
        {error && <p className="problem-text">{error}</p>}
        {!loading && !error && files.length === 0 && (
          <p className="dim">This run made no reviewable file changes.</p>
        )}

        <div className="review-files">
          {files.map((file) => {
            const checks = accepted[file.path] ?? file.hunks.map(() => true)
            const keptCount = checks.filter(Boolean).length
            return (
              <section key={file.path} className="review-file">
                <div className="row-between">
                  <div className="row" style={{ gap: 6 }}>
                    <strong className="mono">{file.path}</strong>
                    <span className="badge">{file.status}</span>
                    <span className="dim" style={{ fontSize: 11.5 }}>
                      {keptCount}/{file.hunks.length} hunk(s) kept
                    </span>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => setAll(file.path, true)}>Keep all</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => setAll(file.path, false)}>Reject all</button>
                  </div>
                </div>
                {file.hunks.map((hunk) => (
                  <div key={hunk.index} className="review-hunk">
                    <label className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        checked={checks[hunk.index] ?? true}
                        onChange={() => toggle(file.path, hunk.index)}
                      />
                      <span className="mono dim" style={{ fontSize: 11.5 }}>
                        {hunk.header} · +{hunk.added} −{hunk.removed}
                      </span>
                    </label>
                    <pre className="review-lines">
                      {hunk.lines.map((line, index) => (
                        <div
                          key={index}
                          className={
                            line.startsWith('+') ? 'review-add' : line.startsWith('-') ? 'review-del' : 'review-context'
                          }
                        >
                          {line || ' '}
                        </div>
                      ))}
                    </pre>
                  </div>
                ))}
              </section>
            )
          })}
        </div>

        <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 10 }}>
          <button className="btn btn-sm" onClick={onClose}>Cancel</button>
          <button className="btn btn-sm btn-primary" disabled={saving || loading || files.length === 0} onClick={() => void submit()}>
            {saving ? 'Applying…' : 'Apply review'}
          </button>
        </div>
      </div>
    </div>
  )
}
