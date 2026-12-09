/** Shared domain types for the AD NOVA model gateway and agent runtime. */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatImage {
  mimeType: string
  /** Base64-encoded image bytes, without a data: prefix. */
  base64: string
}

export interface ChatMessage {
  role: ChatRole
  content: string
  /** Images attached to a user message (only sent to vision models). */
  images?: ChatImage[]
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
}

export interface JsonSchemaProperty {
  type?: string
  description?: string
  enum?: string[]
  items?: JsonSchemaProperty
  default?: unknown
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, JsonSchemaProperty>
    required?: string[]
  }
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface ChatChunk {
  /** Text delta produced by the model. */
  delta?: string
  /** Tool calls emitted by the model (complete, not partial). */
  toolCalls?: ToolCall[]
  usage?: TokenUsage
  finishReason?: string
}

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  tools?: ToolDefinition[]
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
  /** Forces the model to call at least one tool when work is pending. */
  toolChoice?: 'auto' | 'required'
}

export type ProviderKind = 'ollama' | 'openai' | 'anthropic' | 'mock'

export interface ModelInfo {
  /** Stable id used by clients, e.g. "ollama:qwen2.5-coder:7b". */
  id: string
  providerId: string
  /** Name passed to the provider API. */
  name: string
  label: string
  contextWindow: number
  /** USD per 1M prompt tokens. 0 for local inference. */
  inputPerMTokens: number
  /** USD per 1M completion tokens. 0 for local inference. */
  outputPerMTokens: number
  local: boolean
  supportsTools: boolean
  /** The model accepts image input, so captured previews can be attached. */
  supportsVision?: boolean
  /** Free-tier note shown in the UI. */
  note?: string
}

export interface ProviderConfig {
  id: string
  kind: ProviderKind
  label: string
  baseUrl: string
  /** Present only in memory; encrypted before persistence. */
  apiKey?: string
  enabled: boolean
  /** Models this provider exposes. */
  models?: Array<
    Partial<ModelInfo> & { name: string; label?: string }
  >
  headers?: Record<string, string>
}

export interface ArtifactDraft {
  title: string
  kind: 'doc' | 'table'
  content: string
}

export interface SavedArtifact {
  id: string
  title: string
}

/** A named entry in a project's data library (stored as an artifact). */
export interface ProjectDataSummary {
  id: string
  title: string
  kind: 'doc' | 'table'
  bytes: number
  updatedAt: number
}

/** Full project data library entry used by the agent's read tool. */
export interface ProjectDataRecord extends ProjectDataSummary {
  content: string
}

/** What the agent learns about the rendered preview. */
export interface PreviewPerformance {
  ttfbMs?: number
  domContentLoadedMs?: number
  loadMs?: number
  firstPaintMs?: number
  lcpMs?: number
  resources?: number
  transferKb?: number
}

export type PreviewInteraction =
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string }

export interface PreviewSnapshot {
  url: string
  title: string
  viewport: { width: number; height: number }
  document: { width: number; height: number }
  screenshotPath?: string
  /** In-app URL where the capture can be viewed. */
  screenshotUrl?: string
  /** The image itself, used when the run's model supports vision. */
  screenshot?: ChatImage
  /** What was clicked or typed before the capture, as short notes. */
  interactions?: string[]
  /** Text elements that fail a WCAG contrast check. */
  contrast?: string[]
  /** Interactive elements smaller than the 24×24 px target size. */
  tapTargets?: string[]
  /** Navigation and paint timings measured in the page. */
  performance?: PreviewPerformance
  /** Comparison with the stored screenshot baseline for this route. */
  visual?: {
    status: 'new' | 'updated' | 'same' | 'changed'
    changedPercent: number
    baselineAt?: number
  }
  bytes?: number
  console: Array<{ level: 'error' | 'warning' | 'info' | 'debug'; text: string }>
  failedRequests: Array<{ url: string; status?: number; error?: string }>
  /** Elements reaching outside the viewport. */
  overflow: string[]
  brokenImages: string[]
  text: string
}

export interface ProviderHealth {
  providerId: string
  ok: boolean
  detail?: string
  latencyMs?: number
  checkedAt: number
}

export interface Provider {
  readonly id: string
  readonly kind: ProviderKind
  readonly label: string
  readonly baseUrl: string
  /** True when an API key is attached to this provider. */
  readonly hasKey: boolean
  /** Streams a chat completion. Must throw on transport/provider errors. */
  chat(request: ChatRequest): AsyncGenerator<ChatChunk, void, unknown>
  listModels(): Promise<string[]>
  health(): Promise<ProviderHealth>
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'no_provider'
      | 'provider_error'
      | 'rate_limited'
      | 'timeout'
      | 'spend_limit'
      | 'context_overflow'
      | 'aborted',
    readonly retryable = false,
    readonly providerId?: string,
  ) {
    super(message)
    this.name = 'GatewayError'
  }
}
