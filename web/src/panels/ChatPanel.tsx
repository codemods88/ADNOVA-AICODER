import { useEffect, useRef, useState } from 'react'
import type { ModelInfo } from '../api'
import {
  AgentsIcon,
  AlertIcon,
  ArtifactIcon,
  CheckIcon,
  ChevronIcon,
  CloseIcon,
  CodeIcon,
  EyeIcon,
  FilesIcon,
  GitIcon,
  PlayIcon,
  SearchIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  UploadIcon,
} from '../components/Icons'

export interface ProjectDataAttachment {
  id: string
  title: string
}

export interface ChatMessageView {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: number
  /** A cropped preview capture shown with the message. */
  imageUrl?: string
  /** Picker captures are shown in chat and sent with the next prompt. */
  source?: 'prompt' | 'picker'
}

export type ActivityIcon =
  | 'command'
  | 'edit'
  | 'write'
  | 'read'
  | 'search'
  | 'git'
  | 'preview'
  | 'task'
  | 'think'
  | 'info'
  | 'error'

export interface ActivityView {
  id: string
  at: number
  kind: 'tool' | 'info' | 'error'
  text: string
  /** Human-friendly action name, e.g. "Running command". */
  label?: string
  /** Secondary line: the command, path or query being worked on. */
  detail?: string
  /** First line of a tool's output, shown under the action once it finishes. */
  result?: string
  /** Glyph shown in the compact activity list. */
  icon?: ActivityIcon
  /** Live state of a tool call so the row can show a spinner, a check or a failure. */
  status?: 'running' | 'done' | 'failed'
  /** Links a result event back to the activity row that started the call. */
  callId?: string
  /** Round-trip time for a tool call, in milliseconds. */
  durationMs?: number
}

function ActivityGlyph({ icon }: { icon?: ActivityIcon }) {
  switch (icon) {
    case 'command':
      return <TerminalIcon size={12} />
    case 'edit':
      return <CodeIcon size={12} />
    case 'write':
      return <FilesIcon size={12} />
    case 'read':
      return <EyeIcon size={12} />
    case 'search':
      return <SearchIcon size={12} />
    case 'git':
      return <GitIcon size={12} />
    case 'preview':
      return <PlayIcon size={12} />
    case 'task':
      return <AgentsIcon size={12} />
    case 'error':
      return <AlertIcon size={12} />
    case 'think':
      return <span aria-hidden="true">✦</span>
    default:
      return <span className="live-dot" aria-hidden="true" />
  }
}

export interface QuestionView {
  callId: string
  question: string
  options: string[]
}

export interface ApprovalView {
  callId: string
  name: string
  reason: string
  args: Record<string, unknown>
}

export interface RunVerification {
  verified: boolean
  checks: string[]
}

export interface TaskView {
  id: string
  role: string
  title: string
  status: string
  summary?: string
}

export function ChatPanel({
  models,
  modelId,
  onModelChange,
  messages,
  streaming,
  status,
  verification,
  tasks,
  activity,
  approvals,
  questions,
  usage,
  busy,
  queuedCount,
  autoApprove,
  onAutoApproveChange,
  onSend,
  onClearQueue,
  onAttachFiles,
  onPause,
  onResume,
  onCancel,
  onApprove,
  onAnswer,
  onReview,
  onRestore,
  onRetry,
}: {
  models: ModelInfo[]
  modelId: string
  onModelChange: (id: string) => void
  messages: ChatMessageView[]
  streaming: string
  status: 'idle' | 'planning' | 'running' | 'paused' | 'success' | 'failed' | 'cancelled'
  verification: RunVerification | null
  tasks: TaskView[]
  activity: ActivityView[]
  approvals: ApprovalView[]
  questions: QuestionView[]
  usage: { tokens: number; costUsd: number }
  busy: boolean
  /** Number of messages queued while the agent is busy. */
  queuedCount?: number
  /** Approve every tool call in new runs without asking. */
  autoApprove?: boolean
  onAutoApproveChange?: (value: boolean) => void
  onSend: (text: string, attachments?: ProjectDataAttachment[]) => Promise<void> | void
  onClearQueue?: () => void
  onAttachFiles?: (files: File[]) => Promise<ProjectDataAttachment[]>
  onPause: () => void
  onResume: () => void
  onCancel: () => void
  onApprove: (callId: string, approved: boolean) => void
  onAnswer: (callId: string, answer: string | null) => void
  onReview?: () => void
  onRestore?: () => void
  /** Re-runs the last request with the model currently selected above. */
  onRetry?: () => void
}) {
  const [draft, setDraft] = useState('')
  const [reply, setReply] = useState('')
  const [tab, setTab] = useState<'chat' | 'activity'>('chat')
  const [attachments, setAttachments] = useState<ProjectDataAttachment[]>([])
  const [attaching, setAttaching] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  const [expandedActivity, setExpandedActivity] = useState<Set<string>>(new Set())
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const activityScrollRef = useRef<HTMLDivElement | null>(null)
  const attachInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, streaming, activity.length])

  // Keep the expanded trail pinned to the newest action.
  useEffect(() => {
    const node = activityScrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [activity.length, activityOpen])

  const working = status === 'running' || status === 'planning'
  const runningActivity = [...activity].reverse().find((item) => item.status === 'running')
  const activeTask = [...tasks].reverse().find((task) => task.status === 'running')
  const isActivityExpanded = (id: string) => expandedActivity.has(id)
  const toggleActivityItem = (id: string) => {
    setExpandedActivity((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const headline = working
    ? (runningActivity?.label ?? (streaming.trim() ? 'Writing response' : 'Thinking'))
    : status === 'paused'
      ? 'Paused'
      : status === 'success'
        ? 'Run completed'
        : status === 'failed'
          ? 'Run failed'
          : status === 'cancelled'
            ? 'Run cancelled'
            : (activity[activity.length - 1]?.label ?? 'Idle')
  const headlineDetail = working
    ? (runningActivity?.detail ??
      (streaming.trim() ? '' : (activeTask?.title ?? 'Planning the next step')))
    : status === 'paused'
      ? 'Resume or send a message to continue'
      : status === 'failed' || status === 'cancelled'
        ? (activity[activity.length - 1]?.detail ?? '')
        : (activity[activity.length - 1]?.detail ?? '')
  const showActivityBar = tab === 'chat' && (working || status === 'paused' || activity.length > 0)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const text = draft.trim() || (attachments.length ? 'Use the attached project data.' : '')
    if (!text || attaching) return
    // Allow sending messages even when agent is working;
    // the agent will incorporate the message into its current/subsequent task.
    // If the agent is paused, the message will be processed after resume.
    const sentAttachments = attachments
    setDraft('')
    setAttachments([])
    await onSend(text, sentAttachments)
  }

  const attachFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (!files.length || !onAttachFiles || attaching || busy) return
    setAttaching(true)
    try {
      const added = await onAttachFiles(files)
      setAttachments((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...added.filter((item) => !seen.has(item.id))]
      })
    } finally {
      setAttaching(false)
    }
  }

  const activeModel = models.find((m) => m.id === modelId)
  const statusLabel =
    status === 'running' || status === 'planning'
      ? 'Agent working'
      : status === 'paused'
        ? 'Paused'
        : status === 'success'
          ? 'Completed'
          : status === 'failed'
            ? 'Failed'
            : status === 'cancelled'
              ? 'Cancelled'
              : 'Idle'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      <div className="chat-head">
        <div className="row-between">
          <div className="row" style={{ gap: 6 }}>
            <span className={`badge ${status === 'failed' ? 'badge-err' : status === 'running' ? 'badge-accent' : status === 'success' ? 'badge-ok' : ''}`}>
              {statusLabel}
            </span>
            {verification && (status === 'success' || status === 'failed' || status === 'cancelled') && (
              <span
                className={`badge ${verification.verified ? 'badge-ok' : 'badge-warn'}`}
                title={
                  verification.checks.length
                    ? `Project checks: ${verification.checks.join(', ')}`
                    : 'No project typecheck, test or build check ran for this run'
                }
              >
                {verification.verified ? 'Verified' : 'Unverified'}
              </span>
            )}
            {onRestore && (status === 'success' || status === 'failed' || status === 'cancelled') && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={onRestore}
                title="Undo every change from this run using its checkpoint"
              >
                Restore
              </button>
            )}
            {onRetry && (status === 'failed' || status === 'cancelled') && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={onRetry}
                title="Run the last request again with the model selected above"
              >
                Retry
              </button>
            )}
            {onReview && (status === 'success' || status === 'failed' || status === 'cancelled') && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={onReview}
                title="Review this run's file changes hunk by hunk"
              >
                Review changes
              </button>
            )}
            {(status === 'running' || status === 'planning') && (
              <>
                <button className="icon-btn" onClick={onPause} title="Pause agent" aria-label="Pause agent">
                  <StopIcon size={13} />
                </button>
                <button className="icon-btn" onClick={onCancel} title="Cancel run" aria-label="Cancel run">
                  <CloseIcon size={13} />
                </button>
              </>
            )}
            {status === 'paused' && (
              <>
                <button className="icon-btn" onClick={onResume} title="Resume agent" aria-label="Resume agent">
                  <PlayIcon size={13} />
                </button>
                <button className="icon-btn" onClick={onCancel} title="Cancel run" aria-label="Cancel run">
                  <CloseIcon size={13} />
                </button>
              </>
            )}
          </div>
          <span className="dim mono" style={{ fontSize: 11 }}>
            {usage.tokens.toLocaleString()} tokens · ${usage.costUsd.toFixed(4)}
          </span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <label className="label" htmlFor="model-select" style={{ margin: 0 }}>Model</label>
          <select
            id="model-select"
            className="select"
            value={modelId}
            onChange={(event) => onModelChange(event.target.value)}
            style={{ flex: 1 }}
          >
            {models.map((model) => {
              const unpriced = !model.local && (model.inputPerMTokens <= 0 || model.outputPerMTokens <= 0)
              const suffix = model.local
                ? /(?:^|\s)·\s*local\b/i.test(model.label)
                  ? ''
                  : ' · local'
                : model.available === false
                  ? ' · add API key'
                  : unpriced
                    ? ' · set price'
                    : ' · paid'
              return (
                <option key={model.id} value={model.id} disabled={model.available === false || unpriced}>
                  {model.label}{suffix}
                </option>
              )
            })}
          </select>
        </div>
        {onAutoApproveChange && (
          <label
            className="row"
            style={{ gap: 6, fontSize: 11.5, cursor: 'pointer', userSelect: 'none' }}
            title="When enabled, every tool call (commands, file writes) in new runs is approved automatically without asking you."
          >
            <input
              type="checkbox"
              checked={autoApprove ?? false}
              onChange={(event) => onAutoApproveChange(event.target.checked)}
              style={{ margin: 0 }}
            />
            <span>Auto-approve tool calls</span>
          </label>
        )}
        {activeModel && (
          <p className="hint" style={{ margin: 0, fontSize: 11 }}>
            {activeModel.local
              ? 'Local/free inference — no per-token cost.'
              : activeModel.inputPerMTokens > 0 && activeModel.outputPerMTokens > 0
                ? `Paid model: $${activeModel.inputPerMTokens}/M in, $${activeModel.outputPerMTokens}/M out.`
                : 'Paid model: set input and output prices in Admin before running.'}{' '}
            Context {Math.round(activeModel.contextWindow / 1000)}k.
          </p>
        )}
      </div>

      <div className="side-tabs" role="tablist" aria-label="Agent panel sections">
        <button role="tab" aria-selected={tab === 'chat'} className={tab === 'chat' ? 'active' : ''} onClick={() => setTab('chat')} style={{ fontSize: 12, padding: '7px 0' }}>
          Chat
        </button>
        <button role="tab" aria-selected={tab === 'activity'} className={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')} style={{ fontSize: 12, padding: '7px 0' }}>
          Activity {activity.length ? `(${activity.length})` : ''}
        </button>
      </div>

      {tab === 'chat' ? (
        <div className="chat-scroll" ref={scrollRef}>
          {tasks.length > 0 && (
            <div className="task-list">
              {tasks.map((task) => (
                <div key={task.id} className={`task-item ${task.status}`}>
                  <span className="status-dot" aria-hidden="true" />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{task.title}</div>
                    <div className="dim" style={{ fontSize: 11 }}>
                      {task.role} · {task.status}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {messages.length === 0 && !streaming && (
            <div className="dim" style={{ fontSize: 12.5 }}>
              <p style={{ marginTop: 0 }}>Describe a change and the manager agent will plan it, delegate to specialists and run real commands.</p>
              <ul style={{ paddingLeft: 16, margin: 0, lineHeight: 1.9 }}>
                <li>“Create a FastAPI-style JSON API with a health route and tests.”</li>
                <li>“Build a landing page with a pricing table and start the preview.”</li>
                <li>“Fix the failing build and explain the root cause.”</li>
              </ul>
            </div>
          )}

          {messages.map((message) => (
            <div key={message.id} className={`msg ${message.role}`}>
              <span className="who">{message.role === 'user' ? 'You' : 'AD NOVA agent'}</span>
              <div className="bubble">
                {message.text}
                {message.imageUrl && (
                  <a href={message.imageUrl} target="_blank" rel="noreferrer" title="Open the full-size capture">
                    <img className="chat-shot" src={message.imageUrl} alt="Element captured from the preview" />
                  </a>
                )}
              </div>
            </div>
          ))}

          {streaming && (
            <div className="msg assistant">
              <span className="who">AD NOVA agent · streaming</span>
              <div className="bubble">{streaming}<span aria-hidden="true">▍</span></div>
            </div>
          )}

          {approvals.map((approval) => (
            <div key={approval.callId} className="approval" role="alert">
              <div className="row" style={{ gap: 6 }}>
                <AlertIcon size={15} />
                <strong>Approval required</strong>
              </div>
              <div>{approval.reason}</div>
              <code>
                {approval.name}({JSON.stringify(approval.args).slice(0, 300)})
              </code>
              <div className="row" style={{ gap: 6 }}>
                <button className="btn btn-sm btn-primary" onClick={() => onApprove(approval.callId, true)}>
                  <CheckIcon size={13} /> Approve
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => onApprove(approval.callId, false)}>
                  <CloseIcon size={13} /> Deny
                </button>
              </div>
            </div>
          ))}

          {questions.map((item) => (
            <div key={item.callId} className="approval" role="group" aria-label="Agent question">
              <div className="row" style={{ gap: 6 }}>
                <strong>Agent question</strong>
              </div>
              <div>{item.question}</div>
              {item.options.length > 0 && (
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {item.options.map((option) => (
                    <button
                      key={option}
                      className="btn btn-sm"
                      onClick={() => {
                        setReply('')
                        onAnswer(item.callId, option)
                      }}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={reply}
                  placeholder="Or type an answer"
                  onChange={(event) => setReply(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || !reply.trim()) return
                    onAnswer(item.callId, reply.trim())
                    setReply('')
                  }}
                />
                <button
                  className="btn btn-sm btn-primary"
                  disabled={!reply.trim()}
                  onClick={() => {
                    onAnswer(item.callId, reply.trim())
                    setReply('')
                  }}
                >
                  Send
                </button>
                <button className="btn btn-sm btn-ghost" onClick={() => onAnswer(item.callId, null)}>
                  Skip
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="chat-scroll">
          {activity.length === 0 && <p className="dim" style={{ fontSize: 12.5 }}>No agent activity yet.</p>}
          <div className="activity-list">
            {activity.map((item) => {
              const expanded = expandedActivity.has(item.id)
              return (
                <div key={item.id} className="activity-item">
                  <span className="time">{new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                  <div className="body" style={{ color: item.kind === 'error' ? 'var(--err)' : item.kind === 'tool' ? 'var(--text)' : 'var(--text-dim)' }}>
                    <span className="activity-glyph" aria-hidden="true"><ActivityGlyph icon={item.icon} /></span>
                    <button
                      type="button"
                      className="activity-toggle"
                      onClick={() => toggleActivityItem(item.id)}
                      aria-expanded={expanded}
                      title={expanded ? 'Collapse' : 'Expand'}
                    >
                      {expanded ? '−' : '+'}
                    </button>
                    <strong>{item.label ?? item.text}</strong>
                    {expanded && item.detail && <> <code>{item.detail}</code></>}
                    {expanded && item.result && <span className="dim"> — {item.result}</span>}
                    {item.status === 'running' && <span className="live-dot" aria-hidden="true" />}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {showActivityBar && (
        <div className={`live-activity ${activityOpen ? 'open' : ''}`}>
          <button
            type="button"
            className="live-activity-head"
            onClick={() => setActivityOpen((value) => !value)}
            aria-expanded={activityOpen}
            title={activityOpen ? 'Hide what the agent is doing' : 'Show what the agent is doing'}
          >
            <span
              className={`live-spinner ${working ? 'spin' : status}`}
              aria-hidden="true"
            />
            <span className="live-activity-title">{headline}</span>
            {headlineDetail && <span className="live-activity-detail">{headlineDetail}</span>}
            <span className="live-activity-meta">
              {activity.length ? `${activity.length} step${activity.length === 1 ? '' : 's'}` : 'starting'}
            </span>
            <ChevronIcon size={12} className="live-chevron" />
          </button>
          {activityOpen && (
            <div className="live-activity-body" ref={activityScrollRef}>
              {activity.length === 0 ? (
                <p className="dim" style={{ margin: '6px 0', fontSize: 11.5 }}>
                  The agent has not run any tools yet.
                </p>
              ) : (
                activity.map((item) => {
                  const expanded = expandedActivity.has(item.id)
                  return (
                    <div key={item.id} className={`live-step ${item.status ?? item.kind}`}>
                      <span className="live-step-icon" aria-hidden="true">
                        <ActivityGlyph icon={item.icon} />
                      </span>
                      <button
                        type="button"
                        className="activity-toggle"
                        onClick={() => toggleActivityItem(item.id)}
                        aria-expanded={expanded}
                        title={expanded ? 'Collapse' : 'Expand'}
                      >
                        {expanded ? '−' : '+'}
                      </button>
                      <div className="live-step-main">
                        <div className="live-step-row">
                          <span className="live-step-label">{item.label ?? item.text}</span>
                          {expanded && item.detail && <span className="live-step-detail">{item.detail}</span>}
                        </div>
                        {expanded && item.result && <div className="live-step-result">{item.result}</div>}
                      </div>
                      <span className="live-step-time">
                        {item.status === 'running'
                          ? '…'
                          : new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                      </span>
                    </div>
                  )
                })
              )}
            </div>
          )}
        </div>
      )}

      <form className="chat-compose" onSubmit={submit}>
        {attachments.length > 0 && (
          <div className="chat-attachments" aria-label="Attached project data">
            {attachments.map((attachment) => (
              <span key={attachment.id} className="chat-attachment">
                <ArtifactIcon size={12} />
                <span className="truncate">{attachment.title}</span>
                <button
                  type="button"
                  aria-label={`Remove ${attachment.title}`}
                  title={`Remove ${attachment.title}`}
                  onClick={() =>
                    setAttachments((current) => current.filter((item) => item.id !== attachment.id))
                  }
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          className="textarea"
          placeholder={busy ? 'Agent is working…' : 'Ask the agent to build, fix or explain something (Ctrl+Enter to send)'}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              void submit(event)
            }
          }}
          aria-label="Message the agent"
          style={{ minHeight: 62 }}
        />
        <div className="row-between">
          <div className="row" style={{ gap: 6 }}>
            {onAttachFiles && (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  title="Attach project data (Markdown, text or CSV)"
                  aria-label="Attach project data"
                  disabled={attaching || busy}
                  onClick={() => attachInputRef.current?.click()}
                >
                  <UploadIcon size={14} />
                </button>
                <input
                  ref={attachInputRef}
                  type="file"
                  multiple
                  accept=".md,.markdown,.txt,.csv,.tsv,.json,.yaml,.yml,.log"
                  style={{ display: 'none' }}
                  aria-label="Choose project data files"
                  onChange={(event) => void attachFiles(event)}
                />
              </>
            )}
            <span className="dim" style={{ fontSize: 11 }}>
              {attaching ? 'Adding data…' : `${draft.length}/50000`}
            </span>
          </div>
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            {onAttachFiles && (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  title="Attach project data (Markdown, text or CSV)"
                  aria-label="Attach project data"
                  disabled={attaching || busy}
                  onClick={() => attachInputRef.current?.click()}
                >
                  <UploadIcon size={14} />
                </button>
                <input
                  ref={attachInputRef}
                  type="file"
                  multiple
                  accept=".md,.markdown,.txt,.csv,.tsv,.json,.yaml,.yml,.log"
                  style={{ display: 'none' }}
                  aria-label="Choose project data files"
                  onChange={(event) => void attachFiles(event)}
                />
              </>
            )}
            <span className="dim" style={{ fontSize: 11 }}>
              {attaching ? 'Adding data…' : `${draft.length}/50000`}
            </span>
            {busy ? (
              <>
                <button
                  className="btn btn-primary btn-sm"
                  disabled={attaching || (!draft.trim() && !attachments.length)}
                  onClick={(event) => void submit(event as React.FormEvent)}
                >
                  <PlayIcon size={13} />
                  <span style={{ marginLeft: 4, fontSize: 11 }}>Send</span>
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={() => void onCancel()}
                >
                  <StopIcon size={13} />
                  <span style={{ marginLeft: 4, fontSize: 11 }}>Stop</span>
                </button>
              </>
            ) : (
              <button
                className={`btn btn-primary btn-sm`}
                type="button"
                disabled={attaching || (!draft.trim() && !attachments.length)}
                onClick={(event) => void submit(event as React.FormEvent)}
              >
                <PlayIcon size={13} />
                <span style={{ marginLeft: 4, fontSize: 11 }}>Send</span>
              </button>
            )}
            {queuedCount && queuedCount > 0 && (
              <>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => void onClearQueue?.()}
                >
                  <TrashIcon size={13} />
                  <span style={{ marginLeft: 4, fontSize: 11 }}>Clear queue</span>
                </button>
              </>
            )}
          </div>
        </div>
      </form>
    </div>
  )
}
