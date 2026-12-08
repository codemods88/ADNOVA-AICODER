import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError,
  api,
  formatMoney,
  formatTokens,
  openEventStream,
  type AgentEvent,
  type MeResponse,
  type Project,
} from '../api'
import { CodeEditor } from '../components/Editor'
import { TerminalView } from '../components/TerminalView'
import { ChatIcon, CloseIcon, DownloadIcon, EyeIcon, FilesIcon, MenuIcon, TerminalIcon, CodeIcon } from '../components/Icons'
import { Explorer } from '../panels/Explorer'
import {
  ChatPanel,
  type ActivityView,
  type ApprovalView,
  type ChatMessageView,
  type ProjectDataAttachment,
  type QuestionView,
  type RunVerification,
  type TaskView,
} from '../panels/ChatPanel'
import { uploadArtifactFile } from '../artifactFiles'
import { PreviewPanel, type PreviewElement } from '../panels/PreviewPanel'
import { ChangeReview } from '../panels/ChangeReview'
import { ArtifactsPanel } from '../panels/ArtifactsPanel'
import { SecretsPanel } from '../panels/SecretsPanel'
import { lastSentPrompt } from '../retryPrompt'

interface OpenFile {
  path: string
  content: string
  savedContent: string
  mtime: number
}

type CenterTab = 'editor' | 'preview'
type BottomTab = 'terminal' | 'output' | 'problems' | 'artifacts' | 'secrets'

export function WorkspaceScreen({
  me,
  project,
  theme,
  notify,
  onBack,
  onOpenSettings,
  onUsageChanged,
}: {
  me: MeResponse
  project: Project
  theme: 'dark' | 'light'
  notify: (message: string, kind?: 'ok' | 'err') => void
  onBack: () => void
  onOpenSettings: () => void
  onUsageChanged: () => Promise<MeResponse>
}) {
  const [files, setFiles] = useState<OpenFile[]>([])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [centerTab, setCenterTab] = useState<CenterTab>('editor')
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal')
  const [artifactFocusId, setArtifactFocusId] = useState<string | null>(null)
  const [artifactRefreshToken, setArtifactRefreshToken] = useState(0)
  const clearArtifactFocus = useCallback(() => setArtifactFocusId(null), [])
  const [refreshToken, setRefreshToken] = useState(0)
  const [previewSignal, setPreviewSignal] = useState(0)
  const [diff, setDiff] = useState<{ path: string; diff: string } | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [chatOpen, setChatOpen] = useState(true)

  const [models, setModels] = useState(me.models)
  const [modelId, setModelId] = useState(
    me.models.find(
      (model) =>
        model.available !== false &&
        (model.local || (model.inputPerMTokens > 0 && model.outputPerMTokens > 0)),
    )?.id ?? me.models[0]?.id ?? '',
  )
  const [messages, setMessages] = useState<ChatMessageView[]>([])
  const [pickedElements, setPickedElements] = useState<PreviewElement[]>([])
  const [streaming, setStreaming] = useState('')
  const [activity, setActivity] = useState<ActivityView[]>([])
  const [tasks, setTasks] = useState<TaskView[]>([])
  const [approvals, setApprovals] = useState<ApprovalView[]>([])
  const [questions, setQuestions] = useState<QuestionView[]>([])
  const [reviewOpen, setReviewOpen] = useState(false)
  const [problems, setProblems] = useState<Array<{ id: string; text: string }>>([])
  const [output, setOutput] = useState<string[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [status, setStatus] = useState<'idle' | 'planning' | 'running' | 'paused' | 'success' | 'failed' | 'cancelled'>('idle')
  const [verification, setVerification] = useState<RunVerification | null>(null)
  const [usage, setUsage] = useState({ tokens: 0, costUsd: 0 })
  const streamCloseRef = useRef<(() => void) | null>(null)
  /** Attachments sent with the last prompt, so Retry pins the same data. */
  const lastAttachmentsRef = useRef<ProjectDataAttachment[]>([])

  const activeFile = files.find((file) => file.path === activePath) ?? null
  const dirtyPaths = files.filter((file) => file.content !== file.savedContent).map((file) => file.path)
  const retryPrompt = useMemo(() => lastSentPrompt(messages), [messages])

  useEffect(() => {
    setModels(me.models)
    setModelId((current) => {
      const selectable = (model: (typeof me.models)[number]) =>
        model.available !== false &&
        (model.local || (model.inputPerMTokens > 0 && model.outputPerMTokens > 0))
      if (me.models.some((model) => model.id === current && selectable(model))) return current
      // A provider refresh can remove a placeholder such as "auto". Never keep
      // sending a stale model id after the real catalog has been imported.
      return me.models.find(selectable)?.id ?? me.models[0]?.id ?? ''
    })
  }, [me.models])

  // Load prior conversation on open.
  useEffect(() => {
    let cancelled = false
    api<{ messages: Array<{ id: string; role: string; content: string; created_at: number }> }>(
      `/api/projects/${project.id}/messages`,
    )
      .then((data) => {
        if (cancelled) return
        setMessages(
          data.messages.map((message) => ({
            id: message.id,
            role: message.role === 'user' ? 'user' : 'assistant',
            text: message.content,
            at: message.created_at,
          })),
        )
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [project.id])

  useEffect(() => () => streamCloseRef.current?.(), [])

  const addActivity = useCallback((kind: ActivityView['kind'], text: string) => {
    setActivity((current) => [
      ...current.slice(-300),
      { id: `${Date.now()}-${Math.random()}`, at: Date.now(), kind, text },
    ])
  }, [])

  const handleEvent = useCallback(
    (event: AgentEvent) => {
      const type = event.type
      if (type === 'run_started') {
        setStatus('running')
        addActivity('info', `Run started · ${String(event.role)} · ${String(event.modelId)}`)
      } else if (type === 'step_started') {
        addActivity('info', `Step ${String(event.step)}`)
      } else if (type === 'assistant_delta') {
        setStreaming((current) => (current + String(event.text)).slice(-20000))
      } else if (type === 'assistant_message') {
        const text = String(event.text ?? '').trim()
        if (text) {
          setMessages((current) => [
            ...current,
            { id: `a-${Date.now()}-${Math.random()}`, role: 'assistant', text, at: Date.now() },
          ])
        }
        setStreaming('')
      } else if (type === 'tool_call') {
        const args = (event.args ?? {}) as Record<string, unknown>
        const detail =
          typeof args.command === 'string'
            ? args.command
            : typeof args.path === 'string'
              ? args.path
              : JSON.stringify(args).slice(0, 120)
        addActivity('tool', `${String(event.name)} → ${detail}`)
      } else if (type === 'tool_result') {
        const text = String(event.output ?? '')
        addActivity(event.ok ? 'info' : 'error', `${String(event.name)}: ${text.split('\n')[0]?.slice(0, 200) ?? ''}`)
        setOutput((current) => [
          ...current.slice(-400),
          `$ ${String(event.name)}\n${text.slice(0, 4000)}`,
        ])
        if (!event.ok) {
          setProblems((current) => [
            ...current.slice(-100),
            { id: `${Date.now()}-${Math.random()}`, text: `${String(event.name)}: ${text.slice(0, 300)}` },
          ])
        }
      } else if (type === 'approval_required') {
        setApprovals((current) => [
          ...current,
          {
            callId: String(event.callId),
            name: String(event.name),
            reason: String(event.reason),
            args: (event.args ?? {}) as Record<string, unknown>,
          },
        ])
      } else if (type === 'approval_resolved') {
        setApprovals((current) => current.filter((item) => item.callId !== String(event.callId)))
      } else if (type === 'question_required') {
        setQuestions((current) => [
          ...current,
          {
            callId: String(event.callId),
            question: String(event.question),
            options: Array.isArray(event.options) ? event.options.map(String) : [],
          },
        ])
      } else if (type === 'question_answered') {
        setQuestions((current) => current.filter((item) => item.callId !== String(event.callId)))
      } else if (type === 'run_paused') {
        setStatus('paused')
      } else if (type === 'run_resumed') {
        setStatus('running')
      } else if (type === 'task_started') {
        setTasks((current) => {
          const next = current.filter((task) => task.id !== String(event.taskId))
          return [...next, {
            id: String(event.taskId),
            role: String(event.role),
            title: String(event.title),
            status: 'running',
          }]
        })
      } else if (type === 'task_finished') {
        setTasks((current) =>
          current.map((task) =>
            task.id === String(event.taskId)
              ? { ...task, status: String(event.status), summary: String(event.summary ?? '') }
              : task,
          ),
        )
      } else if (type === 'usage') {
        const usagePayload = (event.usage ?? {}) as { totalTokens?: number }
        setUsage({
          tokens: Number(usagePayload.totalTokens ?? 0),
          costUsd: Number(event.costUsd ?? 0),
        })
      } else if (type === 'error') {
        addActivity('error', String(event.message))
      } else if (type === 'run_finished') {
        setStatus(String(event.status) as typeof status)
        setStreaming('')
        setApprovals([])
        setRefreshToken((value) => value + 1)
        setPreviewSignal((value) => value + 1)
        const checks = Array.isArray(event.checks) ? event.checks.map(String) : []
        setVerification({ verified: event.verified === true, checks })
        addActivity(
          event.verified === true ? 'info' : 'error',
          checks.length
            ? `Verification: ${checks.join(', ')} ${event.verified === true ? 'passed' : 'did not pass'}`
            : 'Verification: no typecheck, test or build check ran',
        )
        addActivity('info', `Run ${String(event.status)}`)
        streamCloseRef.current?.()
        streamCloseRef.current = null
        void onUsageChanged()
      }
    },
    [addActivity, onUsageChanged],
  )

  const attachData = async (files: File[]): Promise<ProjectDataAttachment[]> => {
    const attached: ProjectDataAttachment[] = []
    for (const file of files) {
      try {
        const artifact = await uploadArtifactFile(project.id, file)
        attached.push({ id: artifact.id, title: artifact.title })
      } catch (err) {
        notify(`${file.name}: ${err instanceof Error ? err.message : 'could not add data'}`, 'err')
      }
    }
    if (attached.length) {
      setArtifactRefreshToken((value) => value + 1)
      notify(`Added ${attached.length} file${attached.length === 1 ? '' : 's'} to the project data library`)
    }
    return attached
  }

  const send = async (
    text: string,
    recordUser = true,
    attachments: ProjectDataAttachment[] = [],
  ) => {
    lastAttachmentsRef.current = attachments
    const attachmentNote = attachments.length
      ? `\n\nAttached project data: ${attachments.map((item) => item.title).join(', ')}`
      : ''
    if (recordUser) {
      setMessages((current) => [
        ...current,
        { id: `u-${Date.now()}`, role: 'user', text: `${text}${attachmentNote}`, at: Date.now() },
      ])
    }
    setActivity([])
    setTasks([])
    setUsage({ tokens: 0, costUsd: 0 })
    setVerification(null)
    setStatus('planning')
    try {
      const data = await api<{ runId: string }>(`/api/projects/${project.id}/chat`, {
        method: 'POST',
        body: {
          message: text,
          model: modelId || undefined,
          pickedElements: pickedElements.map((element) => ({
            selector: element.selector,
            tag: element.tag,
            text: element.text,
            rect: element.rect,
            styles: element.styles,
            screenshotUrl: element.screenshotUrl,
          })),
          artifactIds: attachments.map((item) => item.id),
        },
      })
      setPickedElements([])
      setRunId(data.runId)
      streamCloseRef.current?.()
      streamCloseRef.current = openEventStream(data.runId, handleEvent, () => {
        setStatus((current) => (current === 'planning' ? 'failed' : current))
      })
    } catch (err) {
      setStatus('failed')
      const message = err instanceof ApiError ? err.message : 'Could not start the agent run'
      addActivity('error', message)
      notify(message, 'err')
    }
  }

  const control = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!runId) return
    try {
      await api(`/api/runs/${runId}/${action}`, { method: 'POST', body: {} })
      if (action === 'cancel') setStatus('cancelled')
      if (action === 'pause') setStatus('paused')
      if (action === 'resume') setStatus('running')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not control the run', 'err')
    }
  }

  const approve = async (callId: string, approved: boolean) => {
    if (!runId) return
    try {
      await api(`/api/runs/${runId}/approve`, { method: 'POST', body: { callId, approved } })
      setApprovals((current) => current.filter((item) => item.callId !== callId))
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not send the approval', 'err')
    }
  }

  const answer = async (callId: string, reply: string | null) => {
    if (!runId) return
    try {
      await api(`/api/runs/${runId}/answer`, { method: 'POST', body: { callId, answer: reply } })
      setQuestions((current) => current.filter((item) => item.callId !== callId))
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not send the answer', 'err')
    }
  }

  const pickElement = (element: PreviewElement) => {
    setPickedElements((current) => [...current, element].slice(-3))
    const styles = Object.entries(element.styles)
      .map(([key, value]) => `${key}: ${value}`)
      .join('; ')
    setMessages((current) => [
      ...current,
      {
        id: `el-${Date.now()}-${Math.random()}`,
        role: 'user',
        at: Date.now(),
        source: 'picker',
        text:
          `Preview element \`${element.selector}\` (${element.tag}, ` +
          `${Math.round(element.rect.width)}×${Math.round(element.rect.height)})` +
          `${element.text ? `\nText: ${element.text}` : ''}\nStyles: ${styles}`,
        imageUrl: element.screenshotUrl,
      },
    ])
    addActivity('info', `Picked element ${element.selector}`)
  }

  const restoreRun = async () => {
    if (!runId) return
    if (
      !window.confirm(
        'Restore the workspace to the checkpoint taken before this run? Changes from this run and from later runs are discarded, and open files are closed.',
      )
    ) {
      return
    }
    try {
      const result = await api<{ restored: number; removed: number }>(`/api/runs/${runId}/restore`, {
        method: 'POST',
        body: {},
      })
      notify(`Restored ${result.restored} file(s) and removed ${result.removed}`)
      setFiles([])
      setActivePath(null)
      setDiff(null)
      setRefreshToken((value) => value + 1)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not restore the checkpoint', 'err')
    }
  }

  const openFile = (path: string, content: string, mtime: number) => {
    setFiles((current) => {
      const existing = current.find((file) => file.path === path)
      if (existing) {
        if (existing.content !== existing.savedContent && existing.content !== content) {
          return current
        }
        return current.map((file) => (file.path === path ? { ...file, content, savedContent: content, mtime } : file))
      }
      return [...current, { path, content, savedContent: content, mtime }]
    })
    setActivePath(path)
    setCenterTab('editor')
    setDiff(null)
  }

  const save = async () => {
    const file = activeFile
    if (!file) return
    try {
      const result = await api<{ mtime: number }>(`/api/projects/${project.id}/file`, {
        method: 'PUT',
        body: { path: file.path, content: file.content, expectedMtime: file.mtime },
      })
      setFiles((current) =>
        current.map((item) =>
          item.path === file.path
            ? { ...item, savedContent: item.content, mtime: result.mtime }
            : item,
        ),
      )
      notify(`Saved ${file.path}`)
      setRefreshToken((value) => value + 1)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        notify('File changed on disk. Reopen it before saving.', 'err')
      } else {
        notify(err instanceof Error ? err.message : 'Save failed', 'err')
      }
    }
  }

  const closeTab = (path: string) => {
    const file = files.find((item) => item.path === path)
    if (file && file.content !== file.savedContent) {
      if (!window.confirm(`${path} has unsaved changes. Close anyway?`)) return
    }
    setFiles((current) => current.filter((item) => item.path !== path))
    if (activePath === path) setActivePath(null)
  }

  const outputText = useMemo(() => output.join('\n\n----\n\n'), [output])

  return (
    <div className={`workspace ${chatOpen ? 'chat-open' : ''}`}>
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="Project explorer">
        <Explorer
          projectId={project.id}
          refreshToken={refreshToken}
          activePath={activePath}
          dirtyPaths={dirtyPaths}
          onOpenFile={openFile}
          onShowDiff={(path, text) => setDiff({ path, diff: text })}
          onOpenSettings={onOpenSettings}
          onArtifactSaved={(artifactId) => {
            setArtifactFocusId(artifactId)
            setArtifactRefreshToken((value) => value + 1)
            setBottomTab('artifacts')
          }}
          notify={notify}
        />
      </aside>

      <section className="editor-area" aria-label="Editor and preview">
        <div className="file-tabs" role="tablist" aria-label="Open files">
          <button
            className={`file-tab ${centerTab === 'editor' && !diff ? 'active' : ''}`}
            onClick={() => { setCenterTab('editor'); setDiff(null) }}
            role="tab"
            aria-selected={centerTab === 'editor' && !diff}
          >
            <CodeIcon size={13} /> Editor
          </button>
          <button
            className={`file-tab ${centerTab === 'preview' ? 'active' : ''}`}
            onClick={() => setCenterTab('preview')}
            role="tab"
            aria-selected={centerTab === 'preview'}
          >
            <EyeIcon size={13} /> Live preview
          </button>
          {files.map((file) => (
            <div
              key={file.path}
              className={`file-tab ${activePath === file.path && centerTab === 'editor' && !diff ? 'active' : ''}`}
              onClick={() => { setActivePath(file.path); setCenterTab('editor'); setDiff(null) }}
              role="tab"
              tabIndex={0}
              aria-selected={activePath === file.path && centerTab === 'editor' && !diff}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { setActivePath(file.path); setCenterTab('editor') }
              }}
              title={file.path}
            >
              <span>{file.path.split('/').pop()}</span>
              {file.content !== file.savedContent && <span className="dirty" aria-label="unsaved" />}
              <button
                className="close"
                onClick={(event) => { event.stopPropagation(); closeTab(file.path) }}
                aria-label={`Close ${file.path}`}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          ))}
          <span className="spacer" />
          <div className="row" style={{ padding: '0 6px', gap: 2 }}>
            <a
              className="icon-btn"
              href={`/api/projects/${project.id}/export`}
              download
              style={{ alignSelf: 'center', flex: '0 0 auto' }}
              title={
                dirtyPaths.length
                  ? 'Save unsaved files before downloading; this downloads the files on disk'
                  : 'Download the saved project source as a .tar.gz archive'
              }
              aria-label="Download project source"
              onClick={(event) => {
                if (
                  dirtyPaths.length &&
                  !window.confirm(
                    'Some open files have unsaved changes. The download uses the saved files on disk. Continue?',
                  )
                ) {
                  event.preventDefault()
                }
              }}
            >
              <DownloadIcon size={15} />
            </a>
            <button
              className="icon-btn"
              onClick={() => setSidebarOpen((value) => !value)}
              title="Toggle explorer"
              aria-label="Toggle explorer"
            >
              <MenuIcon size={15} />
            </button>
          </div>
        </div>

        {diff ? (
          <div className="diff-view" aria-label={`Diff for ${diff.path}`}>
            <div className="row-between" style={{ marginBottom: 8 }}>
              <strong>{diff.path}</strong>
              <button className="btn btn-sm" onClick={() => setDiff(null)}>Close diff</button>
            </div>
            {diff.diff.split('\n').map((line, index) => (
              <div key={index} className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : ''}>
                {line}
              </div>
            ))}
          </div>
        ) : centerTab === 'preview' ? (
          <PreviewPanel
            projectId={project.id}
            notify={notify}
            refreshSignal={previewSignal}
            onPickElement={pickElement}
          />
        ) : activeFile ? (
          <CodeEditor
            path={activeFile.path}
            value={activeFile.content}
            theme={theme}
            onChange={(value) =>
              setFiles((current) =>
                current.map((file) => (file.path === activeFile.path ? { ...file, content: value } : file)),
              )
            }
            onSave={() => void save()}
          />
        ) : (
          <div className="editor-empty">
            <FilesIcon size={26} />
            <h2>Open a file from the explorer</h2>
            <p style={{ maxWidth: 420, margin: 0 }}>
              Edit files here, or ask the agent in the right-hand panel to implement a change. Press{' '}
              <span className="kbd">Ctrl</span> + <span className="kbd">S</span> to save.
            </p>
            <div className="row" style={{ marginTop: 6 }}>
              <button className="btn btn-sm" onClick={() => setCenterTab('preview')}>
                <EyeIcon size={13} /> Open live preview
              </button>
              <button className="btn btn-sm" onClick={onBack}><FilesIcon size={13} /> All projects</button>
            </div>
          </div>
        )}

        <div className="bottom-panel">
          <div className="bottom-tabs" role="tablist" aria-label="Output panels">
            <button className={bottomTab === 'terminal' ? 'active' : ''} onClick={() => setBottomTab('terminal')} role="tab" aria-selected={bottomTab === 'terminal'}>
              <TerminalIcon size={13} /> Terminal
            </button>
            <button className={bottomTab === 'output' ? 'active' : ''} onClick={() => setBottomTab('output')} role="tab" aria-selected={bottomTab === 'output'}>
              Build output
            </button>
            <button className={bottomTab === 'problems' ? 'active' : ''} onClick={() => setBottomTab('problems')} role="tab" aria-selected={bottomTab === 'problems'}>
              Problems {problems.length ? <span className="badge badge-err">{problems.length}</span> : null}
            </button>
            <button
              className={bottomTab === 'artifacts' ? 'active' : ''}
              onClick={() => setBottomTab('artifacts')}
              role="tab"
              aria-selected={bottomTab === 'artifacts'}
              title="Project data library: files you and the agent share"
            >
              Artifacts <span className="tab-sub">Project data</span>
            </button>
            <button className={bottomTab === 'secrets' ? 'active' : ''} onClick={() => setBottomTab('secrets')} role="tab" aria-selected={bottomTab === 'secrets'}>
              Secrets
            </button>
            <span className="spacer" />
            <button
              className="btn btn-ghost btn-sm"
              style={{ margin: '3px 0' }}
              onClick={() => setChatOpen((value) => !value)}
              title="Toggle agent panel"
            >
              <ChatIcon size={13} />
            </button>
          </div>
          <div className="bottom-body">
            <div style={{ display: bottomTab === 'terminal' ? 'block' : 'none', height: '100%' }}>
              <TerminalView projectId={project.id} theme={theme} />
            </div>
            {bottomTab === 'artifacts' && (
              <ArtifactsPanel
                projectId={project.id}
                notify={notify}
                refreshToken={artifactRefreshToken}
                focusId={artifactFocusId}
                onFocusHandled={clearArtifactFocus}
              />
            )}
            {bottomTab === 'secrets' && <SecretsPanel projectId={project.id} notify={notify} />}
            {bottomTab === 'output' && (
              <div className="log-view">
                {outputText || <span className="dim">Agent command output appears here.</span>}
              </div>
            )}
            {bottomTab === 'problems' && (
              <div className="log-view">
                {problems.length === 0 ? (
                  <span className="dim">No problems reported by agent commands.</span>
                ) : (
                  problems.map((problem) => (
                    <div key={problem.id} className="log-line err">{problem.text}</div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      <aside className={`chat-side ${chatOpen ? '' : 'hidden'}`} aria-label="Agent panel">
        <ChatPanel
          models={models}
          modelId={modelId}
          onModelChange={setModelId}
          messages={messages}
          streaming={streaming}
          status={status}
          verification={verification}
          tasks={tasks}
          activity={activity}
          approvals={approvals}
          questions={questions}
          usage={usage}
          busy={status === 'planning' || status === 'running'}
          onSend={(text, attachments) => send(text, true, attachments)}
          onAttachFiles={attachData}
          onPause={() => void control('pause')}
          onResume={() => void control('resume')}
          onCancel={() => void control('cancel')}
          onApprove={(callId, approved) => void approve(callId, approved)}
          onAnswer={(callId, reply) => void answer(callId, reply)}
          onReview={runId ? () => setReviewOpen(true) : undefined}
          onRestore={runId ? () => void restoreRun() : undefined}
          onRetry={
            retryPrompt ? () => void send(retryPrompt, false, lastAttachmentsRef.current) : undefined
          }
        />
        <div style={{ padding: '8px 12px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--muted)' }}>
          <span>Spend cap {formatMoney(me.spendLimitUsd)}</span>
          <span>{formatTokens(usage.tokens)} tokens</span>
        </div>
      </aside>

      {reviewOpen && runId && (
        <ChangeReview runId={runId} onClose={() => setReviewOpen(false)} notify={notify} />
      )}
    </div>
  )
}
