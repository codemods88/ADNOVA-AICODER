export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

let csrfToken = ''

export async function ensureCsrf(): Promise<string> {
  const res = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
  const data = (await res.json()) as { csrfToken?: string }
  csrfToken = data.csrfToken ?? ''
  return csrfToken
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; raw?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (method !== 'GET' && method !== 'HEAD') {
    if (!csrfToken) await ensureCsrf()
    headers['x-adnova-csrf'] = csrfToken
  }
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  })
  if (options.raw) return res as unknown as T
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { error: text.slice(0, 300) }
  }
  if (!res.ok) {
    const message =
      (data as { error?: string })?.error ?? `Request failed with status ${res.status}`
    throw new ApiError(res.status, message, (data as { details?: unknown })?.details)
  }
  return data as T
}

/** Uploads one file into a project directory using multipart form data. */
export async function uploadProjectFile(
  projectId: string,
  targetDir: string,
  file: File,
): Promise<{ path: string }> {
  if (!csrfToken) await ensureCsrf()
  const form = new FormData()
  form.append('path', targetDir)
  form.append('file', file)
  const res = await fetch(`/api/projects/${projectId}/upload`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'x-adnova-csrf': csrfToken },
    body: form,
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { error: text.slice(0, 300) }
  }
  if (!res.ok) {
    const message = (data as { error?: string })?.error ?? `Upload failed with status ${res.status}`
    throw new ApiError(res.status, message, (data as { details?: unknown })?.details)
  }
  return data as { path: string }
}

/** Imports an existing project from a ZIP archive. Creates the project. */
export async function importProjectArchive(
  file: File,
  meta: { name?: string; description?: string },
): Promise<{ project: Project }> {
  if (!csrfToken) await ensureCsrf()
  const form = new FormData()
  form.append('file', file)
  if (meta.name) form.append('name', meta.name)
  if (meta.description) form.append('description', meta.description)
  const res = await fetch('/api/projects/import', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'x-adnova-csrf': csrfToken },
    body: form,
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { error: text.slice(0, 300) }
  }
  if (!res.ok) {
    const message = (data as { error?: string })?.error ?? `Import failed with status ${res.status}`
    throw new ApiError(res.status, message, (data as { details?: unknown })?.details)
  }
  return data as { project: Project }
}

/** Imports an existing project by cloning a Git repository URL. */
export async function importProjectFromGit(
  url: string,
  meta: { name?: string; description?: string },
): Promise<{ project: Project }> {
  return api<{ project: Project }>('/api/projects/import/git', {
    method: 'POST',
    body: { url, ...meta },
  })
}

/** Downloads the whole project as a tar.gz archive. Returns a Blob. */
export async function downloadProject(projectId: string): Promise<Blob> {
  if (!csrfToken) await ensureCsrf()
  const res = await fetch(`/api/projects/${projectId}/export`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { 'x-adnova-csrf': csrfToken },
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = { error: text.slice(0, 300) }
    }
    const message = (data as { error?: string })?.error ?? `Export failed with status ${res.status}`
    throw new ApiError(res.status, message)
  }
  return res.blob()
}

export interface ProjectSecret {
  name: string
  updatedAt: number
}

export interface ModelInfo {
  id: string
  providerId: string
  name: string
  label: string
  contextWindow: number
  inputPerMTokens: number
  outputPerMTokens: number
  local: boolean
  supportsTools: boolean
  note?: string
  /** Paid model whose provider has a key, or a budget is configured. */
  available?: boolean
}

export interface User {
  id: string
  email: string
  name: string
  role: 'admin' | 'user'
  plan: string
  createdAt: number
}

export interface MeResponse {
  user: User
  spendLimitUsd: number
  /** Paid inference is authorised but no limit is set. */
  spendUncapped: boolean
  spentUsd: number
  registrationOpen: boolean
  adsEnabled: boolean
  models: ModelInfo[]
  templates: Array<{ id: string; files: number }>
}

export interface Project {
  id: string
  name: string
  description: string
  template: string
  createdAt: number
  updatedAt: number
  role?: string
}

export interface FileEntry {
  path: string
  type: 'file' | 'dir'
  size?: number
}

export interface ArtifactSummary {
  id: string
  title: string
  kind: string
  created_at: number
  updated_at: number
  bytes: number
  author?: string | null
}

export interface Artifact extends Omit<ArtifactSummary, 'bytes' | 'author'> {
  project_id: string
  content: string
}

export interface Integration {
  id: string
  kind: string
  label: string
  account: string | null
  created_at: number
}

export interface AgentEvent {
  type: string
  runId: string
  taskId?: string
  at: number
  [key: string]: unknown
}

export interface RunView {
  id: string
  projectId: string
  task: string
  status: string
  model: string
  costUsd: number
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null
  subtasks: Array<{
    id: string
    role: string
    title: string
    status: string
    summary?: string
    instructions?: string
    parallel?: boolean
  }>
  createdAt: number
  finishedAt: number | null
}

export function openEventStream(
  runId: string,
  onEvent: (event: AgentEvent) => void,
  onClose?: () => void,
): () => void {
  const source = new EventSource(`/api/runs/${runId}/events`, { withCredentials: true })
  source.onmessage = (message) => {
    try {
      onEvent(JSON.parse(message.data) as AgentEvent)
    } catch {
      /* ignore malformed frame */
    }
  }
  source.onerror = () => {
    source.close()
    onClose?.()
  }
  return () => source.close()
}

export function terminalUrl(projectId: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/ws/terminal?projectId=${encodeURIComponent(projectId)}`
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

export function formatMoney(value: number): string {
  if (value === 0) return '$0.00'
  return `$${value.toFixed(value < 0.01 ? 5 : 2)}`
}

export function relativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp
  const minutes = Math.round(diff / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}
